import json
import logging
import os
import re
import subprocess
import sys
import time
import traceback
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

import redis
from app.celery_app import celery
from app.config import settings
from app.database import SessionLocal
from app.models import MediaAsset, Task
from app.scratchpad import scratchpad
from app.storage import generate_url, get_object_bytes, upload_object
from app.task_logging import categorize_error

logger = logging.getLogger(__name__)

# Cache redis client (re-added: lost in the #66 merge, tasks break without it)
redis_client = redis.from_url(settings.REDIS_URL)

TRANSIENT_ERRORS = ('out of memory', 'oom', 'timeout', 'timeouterror',
                     'connectionerror', 'connection', '429', '503', 'temporarily')
PERMANENT_ERRORS = ('invalid', 'validation', 'bad parameter', 'not found',
                    '404', '403', 'forbidden', 'unauthorized', '401',
                    'unsupported', 'corrupt', 'malformed')


def exponential_backoff(retry_count: int) -> int:
    return (2 ** retry_count) * 60


def is_transient_error(error_msg: str) -> bool:
    if not error_msg:
        return False
    lower = error_msg.lower()
    if any(pe in lower for pe in PERMANENT_ERRORS):
        return False
    return any(te in lower for te in TRANSIENT_ERRORS)


def update_task_retry(db_task: Task, retry_count: int, db) -> None:
    """Update retry tracking fields on task."""
    db_task.retry_count = retry_count
    db_task.last_retry_at = datetime.now(timezone.utc)
    db.commit()


def _ffprobe(args: list) -> str:
    """Run ffprobe with shared boilerplate, return stripped stdout or '' on failure."""
    try:
        result = subprocess.run(
            ["ffprobe", "-v", "error", *args],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=True,
        )
        return result.stdout.strip()
    except Exception:
        return ""


def parse_duration(file_path: str) -> float:
    """Get duration of media file in seconds using ffprobe."""
    raw = _ffprobe(["-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1", file_path])
    try:
        return float(raw) if raw else 0.0
    except Exception as e:
        logger.error(f"Failed to parse duration {file_path}: {e}")
        return 0.0


def parse_frame_rate(file_path: str) -> float:
    """Get the video frame rate in fps using ffprobe (handles rationals like 30000/1001)."""
    raw = _ffprobe(["-select_streams", "v:0",
        "-show_entries", "stream=avg_frame_rate",
        "-of", "default=noprint_wrappers=1:nokey=1", file_path])
    try:
        if "/" in raw:
            num, _, den = raw.partition("/")
            return float(num) / float(den) if den else 0.0
        return float(raw) if raw else 0.0
    except Exception as e:
        logger.error(f"Failed to parse frame rate for {file_path}: {e}")
        return 0.0


def probe_audio_codec(file_path: str) -> str:
    """Return the first audio stream's codec name, or '' when the clip has no audio."""
    return _ffprobe(["-select_streams", "a:0",
        "-show_entries", "stream=codec_name",
        "-of", "default=noprint_wrappers=1:nokey=1", file_path])


def run_ffmpeg_with_progress(cmd, duration: float, task_id: str, celery_task=None) -> None:
    """Run FFmpeg command with subprocess and update progress via Redis/DB."""
    logger.info(f"Running FFmpeg command: {' '.join(cmd)}")

    time_regex = __import__('re').compile(r"time=(\d+):(\d+):(\d+)\.(\d+)")

    db = SessionLocal()
    process = None
    try:
        process = subprocess.Popen(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1
        )

        while True:
            line = process.stdout.readline()
            if not line:
                break

            match = time_regex.search(line)
            if match and duration > 0:
                hours, minutes, seconds, ms = map(int, match.groups())
                current_time = hours * 3600 + minutes * 60 + seconds + ms / 100.0
                percent = min(int((current_time / duration) * 100), 99)

                update_payload = {
                    "task_id": task_id,
                    "status": "PROGRESS",
                    "progress": percent,
                    "error": None
                }
                redis_client.publish("task_updates", json.dumps(update_payload))

                try:
                    db_task = db.query(Task).filter(Task.task_id == task_id).first()
                    if db_task:
                        db_task.progress = percent
                        db.commit()
                except Exception as e:
                    logger.error(f"Failed to update progress for task {task_id}: {e}")

        returncode = process.wait()
        if returncode != 0:
            raise RuntimeError(f"ffmpeg exited with code {returncode}")

    except subprocess.CalledProcessError as e:
        logger.error(f"FFmpeg process encountered error: {e}")
        raise
    finally:
        if process is not None and process.stdout is not None:
            process.stdout.close()
        db.close()

def _handle_task_failure(task_id: str, e: Exception, max_retries: int) -> bool:
    """Handle task failure retry logic. Returns True if retry scheduled."""
    error_msg = str(e)
    tb = traceback.format_exc()
    error_type = categorize_error(error_msg)

    db = SessionLocal()
    try:
        db_task = db.query(Task).filter(Task.task_id == task_id).first()
        if not db_task:
            return False

        current_retry = db_task.retry_count

        if current_retry < max_retries and is_transient_error(error_msg):
            new_retry_count = current_retry + 1
            countdown = exponential_backoff(new_retry_count)
            logger.info(
                f"Transient error for task {task_id}, "
                f"scheduling retry {new_retry_count}/{max_retries} in {countdown}s"
            )
            update_task_retry(db_task, new_retry_count, db)
            db_task.status = "RETRYING"
            db.commit()

            redis_client.publish("task_updates", json.dumps({
                "task_id": task_id,
                "status": "RETRYING",
                "progress": 0,
                "error": f"Retry {new_retry_count}/{max_retries} in {countdown}s: {error_msg}",
                "retry_count": new_retry_count,
                "max_retries": max_retries,
                "error_type": error_type
            }))
            return True
        else:
            db_task.status = "FAILED"
            db_task.error = error_msg
            db_task.traceback = tb
            db_task.error_type = error_type
            db.commit()

            redis_client.publish("task_updates", json.dumps({
                "task_id": task_id,
                "status": "FAILED",
                "progress": 0,
                "error": error_msg,
                "traceback": tb,
                "retry_count": current_retry,
                "max_retries": max_retries,
                "error_type": error_type
            }))
            return False
    finally:
        db.close()


# Fast task endpoint
@celery.task(bind=True, name="app.tasks.process_media_fast", max_retries=3)
def process_media_fast(self, object_name: str, task_type: str = "thumbnail", task_id: str = None):
    logger.info(f"Processing fast task: {task_type} {object_name}")
    # Called directly by process_multimedia_task, __call__ loses the request
    # context, so the dispatcher passes its id explicitly. Fall back to a
    # fresh uuid rather than inserting a NULL task_id (NOT NULL constraint).
    task_id = task_id or self.request.id or str(uuid.uuid4())
    retry_count = self.request.retries

    db = SessionLocal()
    db_task = db.query(Task).filter(Task.task_id == task_id).first()
    if not db_task:
        db_task = Task(task_id=task_id, name=task_type, status="PROCESSING", progress=0,
                       retry_count=retry_count, max_retries=3)
        db.add(db_task)
        db.commit()
    else:
        # Signal handlers pre-create the row under the full Celery name;
        # stamp the short task_type so the dashboard type filter can match.
        db_task.name = task_type
        db_task.retry_count = retry_count
        db_task.status = "PROCESSING"
        db.commit()
    db.close()

    try:
        steps = 4
        for i in range(1, steps + 1):
            time.sleep(1.0)
            percent = int((i / steps) * 100)

            # No request id when invoked via __call__ from the dispatcher;
            # progress still flows through Redis + the Task row below.
            if self.request.id:
                self.update_state(
                    state="PROGRESS",
                    meta={"percent": percent, "status": f"Running fast step {i}/{steps}"}
                )

            update_payload = {
                "task_id": task_id,
                "status": "PROCESSING" if percent < 100 else "COMPLETED",
                "progress": percent,
                "error": None
            }
            redis_client.publish("task_updates", json.dumps(update_payload))

        db = SessionLocal()
        db_task = db.query(Task).filter(Task.task_id == task_id).first()
        if db_task:
            db_task.status = "PROCESSING" if percent < 100 else "COMPLETED"
            db_task.progress = percent
            db.commit()
        db.close()

        processed_name = f"processed/thumb_{object_name.split('/')[-1]}"
        simulated_media = b"Simulated thumbnail content bytes."
        upload_success = upload_object(simulated_media, processed_name, content_type="image/png")

        return {
            "status": "COMPLETED",
            "task_id": task_id,
            "original_object": object_name,
            "processed_url": generate_url(processed_name) if upload_success else None
        }

    except Exception as e:
        logger.error(f"Error executing fast task {task_id}: {e}")
        should_retry = _handle_task_failure(task_id, e, max_retries=3)
        if should_retry and self.request.id:
            raise self.retry(
                exc=e,
                countdown=exponential_backoff(self.request.retries + 1)
            )
        raise

# Heavy task queue endpoint
def record_upscaled_asset(db, object_name: str, processed_name: str, processed_url: str, params=None,
                          content_type: str = "image/png", duration: float = 0.0):
    """Create (or update) a MediaAsset for an upscaled output.

    The upscaled asset records ``source_path`` pointing back at the original
    so the before/after comparison UI can pair them (map #58). Video upscale
    outputs pass ``content_type="video/mp4"`` and the probed clip duration.
    """
    if not processed_name:
        return None
    asset = (
        db.query(MediaAsset)
        .filter(MediaAsset.file_path == processed_name)
        .first()
    )
    title = f"Upscaled: {object_name.split('/')[-1]}"
    if asset:
        asset.title = title
        asset.source_path = object_name
        asset.content_type = content_type
        asset.duration = duration
        db.commit()
        return asset
    asset = MediaAsset(
        title=title,
        file_path=processed_name,
        file_size=0,
        content_type=content_type,
        duration=duration,
        source_path=object_name,
    )
    db.add(asset)
    db.commit()
    return asset

@celery.task(bind=True, name="app.tasks.process_media_heavy", max_retries=3)
def process_media_heavy(self, object_name: str, task_type: str = "transcode", **upscale_kwargs):
    logger.info(f"Processing heavy task: {task_type} {object_name}")
    # See process_media_fast: dispatcher passes its id explicitly; never
    # insert a NULL task_id.
    task_id = upscale_kwargs.pop("task_id", None) or self.request.id or str(uuid.uuid4())
    retry_count = self.request.retries

    try:
        # Parse optional upscale controls (forwarded to the Colab diffusion
        # worker when connected, or applied locally via the CPU fallback).
        params = None
        if task_type in ("upscale", "video_upscale"):
            from app.upscaler import UpscaleParams
            params = UpscaleParams(
                denoise=float(upscale_kwargs.get("denoise", 0.35)),
                controlnet_weight=float(upscale_kwargs.get("controlnet_weight", 0.8)),
                hdr=float(upscale_kwargs.get("hdr", 0.0)),
                fractality=float(upscale_kwargs.get("fractality", 0.0)),
                prompt=upscale_kwargs.get("prompt", "") or "",
            )
        is_colab = redis_client.get("colab:connected") == b"true"
        if is_colab:
            logger.info(f"Colab worker detected! Offloading heavy task {task_type} {object_name}")
            task_payload = {
                "type": "task_dispatch",
                "task_id": task_id,
                "task_type": task_type,
                "parameters": {
                    "object_name": object_name,
                    "input_url": generate_url(object_name)
                }
            }

            if params is not None:
                task_payload["parameters"].update(params.as_colab_parameters())
            redis_client.publish("colab_dispatches", json.dumps(task_payload))
            redis_client.rpush("colab_pending_tasks_http", json.dumps(task_payload))
            redis_client.expire("colab_pending_tasks_http", 3600)

            result_key = f"colab_task_result:{task_id}"
            timeout = 120
            start_time = time.time()
            while time.time() - start_time < timeout:
                res_data = redis_client.get(result_key)
                if res_data:
                    res = json.loads(res_data)

                    db = SessionLocal()
                    try:
                        db_task = db.query(Task).filter(Task.task_id == task_id).first()
                        if res.get("status") == "SUCCESS":
                            output = res.get("output", {})
                            processed_url = output.get("url", "")
                            processed_name = output.get("filename", f"processed_{object_name.split('/')[-1]}")

                            if db_task:
                                db_task.status = "COMPLETED"
                                db_task.progress = 100
                                db.commit()

                            redis_client.publish("task_updates", json.dumps({
                                "task_id": task_id,
                                "status": "COMPLETED",
                                "progress": 100,
                                "error": None
                            }))

                            return {
                                "status": "COMPLETED",
                                "task_id": task_id,
                                "original_object": object_name,
                                "processed_url": processed_url
                            }
                        else:
                            error_msg = res.get("error", "Task failed in Colab")
                            if db_task:
                                db_task.status = "FAILED"
                                db_task.error = error_msg
                                db.commit()

                            redis_client.publish("task_updates", json.dumps({
                                "task_id": task_id,
                                "status": "FAILED",
                                "progress": 0,
                                "error": error_msg
                            }))
                            raise Exception(error_msg)
                    finally:
                        db.close()
                time.sleep(0.5)

            db = SessionLocal()
            try:
                db_task = db.query(Task).filter(Task.task_id == task_id).first()
                if db_task:
                    db_task.status = "FAILED"
                    db_task.error = "Execution timed out waiting for Colab worker response"
                    db.commit()
            finally:
                db.close()

            redis_client.publish("task_updates", json.dumps({
                "task_id": task_id,
                "status": "FAILED",
                "progress": 0,
                "error": "Colab execution timed out"
            }))
            raise TimeoutError("Colab execution timed out")
        if task_type == "upscale":
            from app.services.upscaler import execute_upscale_job
            output_name = f"processed/upscaled_{Path(object_name).stem}.png"
            try:
                execute_upscale_job(
                    task_id=task_id,
                    image_path=object_name,
                    scale=int(upscale_kwargs.get("scale", 2)),
                    creativity=float(upscale_kwargs.get("creativity", 0.0)),
                    resemblance=float(upscale_kwargs.get("resemblance", 0.0)),
                    fractality=float(upscale_kwargs.get("fractality", 0.0)),
                    hdr=float(upscale_kwargs.get("hdr", 0.0)),
                    category=str(upscale_kwargs.get("category", "universal")),
                    prompt=upscale_kwargs.get("prompt"),
                    output_path=output_name,
                )
                with SessionLocal() as db:
                    db_task = db.query(Task).filter(Task.task_id == task_id).first()
                    if db_task and db_task.status == "FAILED":
                        raise RuntimeError(db_task.error or "Upscale execution failed")
                    record_upscaled_asset(db, object_name, output_name, generate_url(output_name), params)
                return {
                    "status": "COMPLETED",
                    "task_id": task_id,
                    "original_object": object_name,
                    "processed_name": output_name,
                    "processed_url": generate_url(output_name),
                }
            except Exception as e:
                logger.error(f"Error executing local upscale task {task_id}: {e}")
                raise
        if task_type == "video_upscale":
            try:
                # Temporal blend is nearly free (one weighted average per
                # frame) so it is the default; pass temporal_strength=0 to
                # disable it (#65).
                temporal_strength = float(upscale_kwargs.get("temporal_strength", 0.25))
                result = run_video_upscale_task(
                    object_name, params, task_id=task_id, celery_task=self,
                    temporal_strength=temporal_strength,
                )
                with SessionLocal() as db:
                    db_task = db.query(Task).filter(Task.task_id == task_id).first()
                    if db_task:
                        db_task.status = "COMPLETED"
                        db_task.progress = 100
                        db.commit()
                    record_upscaled_asset(
                        db, object_name,
                        result.get("processed_name"), result.get("processed_url"), params,
                        content_type="video/mp4", duration=result.get("duration", 0.0),
                    )
                redis_client.publish("task_updates", json.dumps({
                    "task_id": task_id,
                    "status": "COMPLETED",
                    "progress": 100,
                    "error": None,
                }))
                return result
            except Exception as e:
                logger.error(f"Error executing local video upscale task {task_id}: {e}")
                with SessionLocal() as db:
                    db_task = db.query(Task).filter(Task.task_id == task_id).first()
                    if db_task:
                        db_task.status = "FAILED"
                        db_task.error = str(e)
                        db.commit()
                redis_client.publish("task_updates", json.dumps({
                    "task_id": task_id,
                    "status": "FAILED",
                    "progress": 0,
                    "error": str(e),
                }))
                raise
        return _original_process_media_heavy(self, object_name, task_type, params, task_id=task_id)
    except Exception as e:
        should_retry = _handle_task_failure(task_id, e, max_retries=3)
        if should_retry and self.request.id:
            countdown = exponential_backoff(retry_count)
            raise self.retry(countdown=countdown, exc=e)
        raise


def _publish_task_progress(task_id: str, percent: int, status_text: str, celery_task=None):
    """Update Celery state, the Redis pub/sub feed, and the Task row with progress."""
    # celery_task may be a bound task invoked via __call__ (dispatcher path),
    # whose request has no id - update_state would raise ValueError.
    if celery_task is not None and getattr(getattr(celery_task, "request", None), "id", None):
        celery_task.update_state(state="PROGRESS", meta={"percent": percent, "status": status_text})
    redis_client.publish("task_updates", json.dumps({
        "task_id": task_id, "status": "PROCESSING", "progress": percent, "error": None
    }))
    db = SessionLocal()
    try:
        db_task = db.query(Task).filter(Task.task_id == task_id).first()
        if db_task:
            db_task.status = "PROCESSING"
            db_task.progress = percent
            db.commit()
    except Exception as e:
        logger.error(f"Failed to update progress for task {task_id}: {e}")
    finally:
        db.close()


def run_video_upscale_task(
    object_name: str,
    params,
    task_id: str,
    scale: float = 4.0,
    temporal_strength: float = 0.0,
    celery_task=None,
) -> dict:
    """Run the local CPU frame-by-frame video upscale fallback (map #62 MVV).

    Downloads the clip, extracts a PNG frame sequence onto the scratchpad,
    upscales every frame through the still-image tile pipeline
    (``upscale_image_bytes``), re-encodes with ffmpeg (libx264 + yuv420p +
    audio pass-through when the source codec is MP4-safe), uploads the result
    to ``processed/video_upscaled_<stem>.mp4`` and returns the result dict.
    Used when no Colab worker is connected.

    When ``temporal_strength`` > 0 a motion-aware temporal blend pass (#65) is
    applied per frame to reduce upscale flicker between frames.
    """
    from app.storage import s3_client
    from app.upscaler import upscale_image_bytes

    logger.info("Running local CPU video upscale for %s", object_name)

    temp_in = scratchpad.get_temp_path(suffix="_in.mp4")
    temp_out = scratchpad.get_temp_path(suffix="_out.mp4")
    frames_dir = scratchpad.base_dir / f"video_upscale_{task_id}_frames"
    upscaled_dir = scratchpad.base_dir / f"video_upscale_{task_id}_upscaled"
    frames_dir.mkdir(parents=True, exist_ok=True)
    upscaled_dir.mkdir(parents=True, exist_ok=True)

    try:
        s3_client.download_file(settings.MINIO_BUCKET_NAME, object_name, str(temp_in))

        duration = parse_duration(str(temp_in))
        if duration == 0.0:
            duration = 10.0
        fps = parse_frame_rate(str(temp_in))
        if fps <= 0.0:
            fps = 30.0
        audio_codec = probe_audio_codec(str(temp_in))

        # 1. Extract frames as a PNG sequence (exact source frame count).
        extract_cmd = [
            "ffmpeg", "-y", "-i", str(temp_in),
            "-map", "0:v:0", "-vsync", "0",
            "-c:v", "png", str(frames_dir / "frame_%06d.png"),
        ]
        run_ffmpeg_with_progress(extract_cmd, duration, task_id, celery_task=celery_task)

        frame_paths = sorted(frames_dir.glob("frame_*.png"))
        total_frames = len(frame_paths)
        if total_frames == 0:
            raise RuntimeError(f"No frames extracted from {object_name}")

        # 2. Upscale every frame through the still-image tile pipeline, with an
        #    optional motion-aware temporal blend against the previous frame
        #    to suppress per-frame flicker (#65).
        prev_source = None
        prev_upscaled = None
        for idx, frame_path in enumerate(frame_paths, start=1):
            frame_bytes = frame_path.read_bytes()
            upscaled_bytes = upscale_image_bytes(frame_bytes, params, scale=scale)
            if temporal_strength > 0.0:
                from io import BytesIO
                from PIL import Image as _PILImage
                from app.upscaler import apply_temporal_blend
                source_img = _PILImage.open(BytesIO(frame_bytes)).convert("RGB")
                upscaled_img = _PILImage.open(BytesIO(upscaled_bytes)).convert("RGB")
                upscaled_img = apply_temporal_blend(
                    upscaled_img, prev_upscaled, strength=temporal_strength,
                    source_current=source_img, source_previous=prev_source,
                )
                buf = BytesIO()
                upscaled_img.save(buf, format="PNG")
                upscaled_bytes = buf.getvalue()
                prev_source = source_img
                prev_upscaled = upscaled_img
            (upscaled_dir / frame_path.name).write_bytes(upscaled_bytes)
            percent = min(int((idx / total_frames) * 100), 99)
            _publish_task_progress(task_id, percent, f"Upscaling frame {idx}/{total_frames}", celery_task)

        # 3. Re-encode: libx264, yuv420p, CRF 18, faststart; audio pass-through
        #    when the source codec is MP4-safe (aac/mp3), else re-encode to AAC.
        encode_cmd = [
            "ffmpeg", "-y",
            "-framerate", str(fps),
            "-i", str(upscaled_dir / "frame_%06d.png"),
            "-i", str(temp_in),
            "-map", "0:v:0", "-map", "1:a:0?",
            "-c:v", "libx264", "-preset", "slow", "-crf", "18",
            "-pix_fmt", "yuv420p", "-profile:v", "high", "-level", "4.0",
        ]
        if audio_codec in ("aac", "mp3"):
            encode_cmd += ["-c:a", "copy"]
        elif audio_codec:
            encode_cmd += ["-c:a", "aac", "-b:a", "192k"]
        encode_cmd += ["-movflags", "+faststart", str(temp_out)]
        run_ffmpeg_with_progress(encode_cmd, duration, task_id, celery_task=celery_task)

        # 4. Upload the upscaled clip.
        base_name = object_name.split("/")[-1]
        stem, _, _ = base_name.rpartition(".")
        processed_name = f"processed/video_upscaled_{stem}.mp4"
        with open(str(temp_out), "rb") as f:
            upload_success = upload_object(f.read(), processed_name, content_type="video/mp4")
        if not upload_success:
            raise RuntimeError(f"Failed to upload upscaled video {processed_name}")

        return {
            "status": "COMPLETED",
            "task_id": task_id,
            "original_object": object_name,
            "processed_url": generate_url(processed_name),
            "processed_name": processed_name,
            "duration": duration,
            "frames": total_frames,
            "params": params.as_colab_parameters(),
            "colab": False,
        }
    finally:
        scratchpad.remove_path(temp_in)
        scratchpad.remove_path(temp_out)
        scratchpad.remove_path(frames_dir)
        scratchpad.remove_path(upscaled_dir)


def _original_process_media_heavy(self, object_name: str, task_type: str = "transcode", params=None, task_id: str = None):
    logger.info(f"Processing heavy task: {task_type} {object_name}")
    task_id = task_id or self.request.id or str(uuid.uuid4())

    temp_in = scratchpad.get_temp_path(suffix="_in.mp4")
    temp_out = scratchpad.get_temp_path(suffix="_out.mp4")

    db = SessionLocal()
    db_task = db.query(Task).filter(Task.task_id == task_id).first()
    if not db_task:
        db_task = Task(task_id=task_id, name=task_type, status="PROCESSING", progress=0)
        db.add(db_task)
        db.commit()
    else:
        # See process_media_fast: stamp the short type for the dashboard filter.
        db_task.name = task_type
        db_task.status = "PROCESSING"
        db.commit()
    db.close()

    from app.storage import s3_client
    try:
        s3_client.download_file(settings.MINIO_BUCKET_NAME, object_name, str(temp_in))

        duration = parse_duration(str(temp_in))
        if duration == 0.0:
            duration = 10.0

        cmd = ["ffmpeg", "-y", "-i", str(temp_in), "-vcodec", "libx264", "-acodec", "aac", str(temp_out)]
        run_ffmpeg_with_progress(cmd, duration, task_id, celery_task=self)

        processed_name = f"processed/{object_name.split('/')[-1]}"
        with open(str(temp_out), "rb") as f:
            upload_success = upload_object(f.read(), processed_name, content_type="video/mp4")

        db = SessionLocal()
        db_task = db.query(Task).filter(Task.task_id == task_id).first()
        if db_task:
            db_task.status = "COMPLETED"
            db_task.progress = 100
            db.commit()
        db.close()

        redis_client.publish("task_updates", json.dumps({
            "task_id": task_id,
            "status": "COMPLETED",
            "progress": 100,
            "error": None
        }))

        return {
            "status": "COMPLETED",
            "task_id": task_id,
            "original_object": object_name,
            "processed_url": generate_url(processed_name) if upload_success else None
        }

    except Exception as e:
        logger.error(f"Error executing heavy task {task_id}: {e}")
        should_retry = _handle_task_failure(task_id, e, max_retries=3)
        if should_retry and self.request.id:
            raise self.retry(
                exc=e,
                countdown=exponential_backoff(self.request.retries + 1)
            )
        raise
    finally:
        scratchpad.remove_path(temp_in)
        scratchpad.remove_path(temp_out)


# Backward compatibility
@celery.task(bind=True)
def process_multimedia_task(self, object_name: str, task_type: str = "transcode", **upscale_kwargs):
    if task_type in ["thumbnail", "waveform"]:
        return process_media_fast(object_name, task_type, task_id=self.request.id)
    else:
        return process_media_heavy(object_name, task_type, task_id=self.request.id, **upscale_kwargs)


@celery.task(bind=True, name="app.tasks.process_upscale_task")
def process_upscale_task(self, task_id: str, object_name: str, params: dict):
    logger.info(f"Starting upscale task: {task_id} for {object_name} with params {params}")
    
    # Check Colab availability
    is_colab = redis_client.get("colab:connected") == b"true"
    if is_colab:
        logger.info(f"Colab worker detected! Offloading upscale task {task_id}")
        task_payload = {
            "type": "task_dispatch",
            "task_id": task_id,
            "task_type": "upscale",
            "parameters": {
                "object_name": object_name,
                "input_url": generate_url(object_name),
                **params
            }
        }
        redis_client.publish("colab_dispatches", json.dumps(task_payload))
        redis_client.rpush("colab_pending_tasks_http", json.dumps(task_payload))
        redis_client.expire("colab_pending_tasks_http", 3600)
        
        # Wait for result in Redis
        result_key = f"colab_task_result:{task_id}"
        timeout = 180
        start_time = time.time()
        while time.time() - start_time < timeout:
            res_data = redis_client.get(result_key)
            if res_data:
                res = json.loads(res_data)
                
                db = SessionLocal()
                try:
                    db_task = db.query(Task).filter(Task.task_id == task_id).first()
                    if res.get("status") == "SUCCESS":
                        output = res.get("output", {})
                        processed_url = output.get("url", "")
                        processed_name = output.get("filename", f"processed_{object_name.split('/')[-1]}")
                        
                        if db_task:
                            db_task.status = "COMPLETED"
                            db_task.progress = 100
                        db.commit()
                        
                        redis_client.publish("task_updates", json.dumps({
                            "task_id": task_id,
                            "status": "COMPLETED",
                            "progress": 100,
                            "error": None
                        }))
                        
                        # Create MediaAsset record
                        asset = MediaAsset(
                            title=f"Upscaled: {object_name.split('/')[-1]}",
                            file_path=processed_name,
                            file_size=0,
                            content_type="image/png"
                        )
                        db.add(asset)
                        db.commit()
                        
                        return {
                            "status": "COMPLETED",
                            "task_id": task_id,
                            "original_object": object_name,
                            "processed_url": processed_url
                        }
                    else:
                        error_msg = res.get("error", "Task failed on Colab")
                        if db_task:
                            db_task.status = "FAILED"
                            db_task.error = error_msg
                        db.commit()
                        
                        redis_client.publish("task_updates", json.dumps({
                            "task_id": task_id,
                            "status": "FAILED",
                            "progress": 0,
                            "error": error_msg
                        }))
                        raise Exception(error_msg)
                finally:
                    db.close()
            time.sleep(0.5)
            
        # Timeout
        db = SessionLocal()
        try:
            db_task = db.query(Task).filter(Task.task_id == task_id).first()
            if db_task:
                db_task.status = "FAILED"
                db_task.error = "Execution timed out waiting for Colab worker response"
            db.commit()
        finally:
            db.close()
            
        redis_client.publish("task_updates", json.dumps({
            "task_id": task_id,
            "status": "FAILED",
            "progress": 0,
            "error": "Colab execution timed out"
        }))
        raise TimeoutError("Colab execution timed out")
        
    # Local fallback processing via shared upscaler service
    from app.services.upscaler import execute_upscale_job

    db = SessionLocal()
    db_task = db.query(Task).filter(Task.task_id == task_id).first()
    if not db_task:
        db_task = Task(task_id=task_id, name="upscale", status="PROCESSING", progress=0)
        db.add(db_task)
        db.commit()
    db.close()

    try:
        processed_name = f"processed/scaled_{int(time.time())}_{object_name.split('/')[-1]}"
        execute_upscale_job(
            task_id=task_id,
            image_path=object_name,
            scale=int(params.get("scale", 2)),
            creativity=float(params.get("creativity", 0.0)),
            resemblance=float(params.get("resemblance", 0.0)),
            fractality=float(params.get("fractality", 0.0)),
            hdr=float(params.get("hdr", 0.0)),
            category=str(params.get("category", "universal")),
            prompt=params.get("prompt"),
            output_path=processed_name,
            preview=bool(params.get("preview", False)),
        )

        with SessionLocal() as db:
            db_t = db.query(Task).filter(Task.task_id == task_id).first()
            if db_t and db_t.status == "FAILED":
                raise RuntimeError(db_t.error or "Upscale execution failed")

        return {
            "status": "COMPLETED",
            "task_id": task_id,
            "original_object": object_name,
            "processed_url": generate_url(processed_name),
            "processed_name": processed_name,
        }
    except Exception as e:
        logger.error(f"Error executing upscale task {task_id}: {e}")
        db = SessionLocal()
        try:
            db_t = db.query(Task).filter(Task.task_id == task_id).first()
            if db_t:
                db_t.status = "FAILED"
                db_t.error = str(e)
            db.commit()
        finally:
            db.close()
        redis_client.publish("task_updates", json.dumps({
            "task_id": task_id,
            "status": "FAILED",
            "progress": 0,
            "error": str(e)
        }))
        raise e

class CLIPEmbedder:
    _model = None
    _processor = None
    
    @classmethod
    def get_model_and_processor(cls):
        if cls._model is None or cls._processor is None:
            import torch
            from transformers import CLIPModel, CLIPProcessor
            device = "cuda" if torch.cuda.is_available() else "cpu"
            logger.info(f"Loading CLIP model onto {device}...")
            cls._model = CLIPModel.from_pretrained('openai/clip-vit-base-patch32').to(device)
            cls._processor = CLIPProcessor.from_pretrained('openai/clip-vit-base-patch32')
        return cls._model, cls._processor

    @classmethod
    def embed_text(cls, text: str) -> list[float]:
        import torch
        model, processor = cls.get_model_and_processor()
        device = next(model.parameters()).device
        inputs = processor(text=[text], return_tensors='pt', padding=True, truncation=True)
        inputs = {k: v.to(device) for k, v in inputs.items()}
        with torch.no_grad():
            outputs = model.get_text_features(**inputs)
            feats = outputs.pooler_output
            feats = feats / feats.norm(p=2, dim=-1, keepdim=True)
            emb = feats[0].tolist()
        return cls.pad_embedding(emb)

    @classmethod
    def embed_image(cls, image_bytes: bytes) -> list[float]:
        import torch
        from PIL import Image
        import io
        model, processor = cls.get_model_and_processor()
        device = next(model.parameters()).device
        img = Image.open(io.BytesIO(image_bytes)).convert("RGB")
        inputs = processor(images=img, return_tensors='pt')
        inputs = {k: v.to(device) for k, v in inputs.items()}
        with torch.no_grad():
            outputs = model.get_image_features(**inputs)
            feats = outputs.pooler_output
            feats = feats / feats.norm(p=2, dim=-1, keepdim=True)
            emb = feats[0].tolist()
        return cls.pad_embedding(emb)

    @classmethod
    def pad_embedding(cls, emb: list[float], target_dim: int = 384) -> list[float]:
        if len(emb) < target_dim:
            emb = emb + [0.0] * (target_dim - len(emb))
        return emb[:target_dim]


@celery.task(bind=True, name="app.tasks.generate_media_embedding")
def generate_media_embedding(self, asset_id: int):
    logger.info(f"Generating embedding for MediaAsset id: {asset_id}")
    db = SessionLocal()
    try:
        asset = db.query(MediaAsset).filter(MediaAsset.id == asset_id).first()
        if not asset:
            logger.error(f"MediaAsset {asset_id} not found")
            return
        
        is_image = False
        if asset.content_type and asset.content_type.startswith("image/"):
            is_image = True
        
        if is_image:
            try:
                from app.storage import s3_client
                response = s3_client.get_object(Bucket=settings.MINIO_BUCKET_NAME, Key=asset.file_path)
                file_bytes = response['Body'].read()
                embedding = CLIPEmbedder.embed_image(file_bytes)
            except Exception as e:
                logger.error(f"Failed to generate image embedding for {asset.file_path}: {e}. Falling back to text embedding of title.")
                is_image = False
        
        if not is_image:
            clean_title = asset.title
            if '.' in clean_title:
                clean_title = clean_title.rsplit('.', 1)[0]
            clean_title = clean_title.replace('_', ' ').replace('-', ' ').strip()
            embedding = CLIPEmbedder.embed_text(clean_title)
        
        asset.embedding = embedding
        db.commit()
        logger.info(f"Successfully stored embedding for MediaAsset {asset_id}")
    except Exception as e:
        logger.error(f"Error generating embedding for asset {asset_id}: {e}")
        db.rollback()
    finally:
        db.close()


@celery.task(bind=True, name="app.tasks.extract_media_subtitles")
def extract_media_subtitles(self, asset_id: int):
    """Background extraction of embedded subtitle tracks into WebVTT (#109)."""
    logger.info(f"Checking for embedded subtitles on MediaAsset id: {asset_id}")
    db = SessionLocal()
    try:
        asset = db.query(MediaAsset).filter(MediaAsset.id == asset_id).first()
        if not asset:
            logger.error(f"MediaAsset {asset_id} not found for subtitle extraction")
            return []

        from app.services.subtitles import extract_and_save_embedded_subtitles
        tracks = extract_and_save_embedded_subtitles(db, asset)
        logger.info(f"Extracted {len(tracks)} embedded subtitle track(s) for MediaAsset {asset_id}")
        return [t.id for t in tracks]
    except Exception as e:
        logger.warning(f"Failed extracting subtitles for asset {asset_id}: {e}")
        db.rollback()
        return []
    finally:
        db.close()


if __name__ == "__main__":
    print("Starting manual backfill of missing embeddings...")
    db = SessionLocal()
    try:
        assets = db.query(MediaAsset).filter(MediaAsset.embedding == None).all()
        print(f"Found {len(assets)} media assets with missing embeddings.")
        for asset in assets:
            print(f"Processing asset {asset.id}: {asset.title} ({asset.content_type})...")
            try:
                is_image = False
                if asset.content_type and asset.content_type.startswith("image/"):
                    is_image = True
                
                if is_image:
                    try:
                        from app.storage import s3_client
                        response = s3_client.get_object(Bucket=settings.MINIO_BUCKET_NAME, Key=asset.file_path)
                        file_bytes = response['Body'].read()
                        embedding = CLIPEmbedder.embed_image(file_bytes)
                    except Exception as e:
                        print(f"failed image embedding for {asset.file_path}: {e}, falling back to title text")
                        is_image = False
                
                if not is_image:
                    clean_title = asset.title
                    if '.' in clean_title:
                        clean_title = clean_title.rsplit('.', 1)[0]
                    clean_title = clean_title.replace('_', ' ').replace('-', ' ').strip()
                    embedding = CLIPEmbedder.embed_text(clean_title)
                
                asset.embedding = embedding
                db.commit()
                print(f"Generated embedding for asset {asset.id}.")
            except Exception as inner_e:
                print(f"Error processing asset {asset.id}: {inner_e}")
                db.rollback()
        print("Backfill complete.")
    finally:
        db.close()



@celery.task(bind=True, name="app.tasks.export_batch_zip")
def export_batch_zip(self, paths, export_format="original"):
    """Zip the requested storage objects into a single archive and return its URL.

    Optional per-file format conversion is attempted (video -> mp4 via ffmpeg,
    image -> webp via Pillow). Any conversion failure falls back to the original
    bytes so the batch export always completes.
    """
    import io as _io
    import zipfile

    from app.storage import get_object_stream

    task_id = self.request.id
    total = len(paths)
    logger.info(f"Batch export task {task_id} started for {total} object(s), format={export_format}")

    def _update_progress(percent, status_text, db_status):
        self.update_state(
            state="PROGRESS",
            meta={"percent": percent, "status": status_text},
        )
        db = SessionLocal()
        try:
            db_task = db.query(Task).filter(Task.task_id == task_id).first()
            if db_task:
                db_task.status = db_status
                db_task.progress = percent
                db.commit()
        finally:
            db.close()
        redis_client.publish(
            "task_updates",
            json.dumps({"task_id": task_id, "status": db_status, "progress": percent}),
        )

    def _fetch_bytes(object_name):
        return b"".join(get_object_stream(object_name))

    def _convert_bytes(raw, filename, target_format):
        """Attempt in-memory conversion; returns (converted, arc_name) or raises."""
        ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
        if target_format == "video-mp4" and ext in ("mp4", "mov", "webm", "mkv", "avi", "ogg", "m4v"):
            import subprocess
            import tempfile
            with tempfile.TemporaryDirectory() as tmp:
                src = f"{tmp}/input.{ext}"
                dst = f"{tmp}/output.mp4"
                with open(src, "wb") as fh:
                    fh.write(raw)
                cmd = ["ffmpeg", "-y", "-i", src, "-c:v", "libx264", "-preset", "fast", "-c:a", "aac", dst]
                result = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                if result.returncode != 0:
                    raise RuntimeError(result.stderr[-500:])
                with open(dst, "rb") as fh:
                    converted = fh.read()
                return converted, filename.rsplit(".", 1)[0] + ".mp4"
        elif target_format == "image-webp" and ext in ("png", "jpg", "jpeg", "gif", "bmp", "webp"):
            try:
                from PIL import Image
            except ImportError:
                raise RuntimeError("Pillow not installed")
            import io as _img_io
            img = Image.open(_img_io.BytesIO(raw))
            buf = _img_io.BytesIO()
            img.save(buf, format="WEBP", quality=85)
            return buf.getvalue(), filename.rsplit(".", 1)[0] + ".webp"
        raise RuntimeError("unsupported conversion target")

    zip_buffer = _io.BytesIO()
    processed = 0
    used_names = set()
    try:
        with zipfile.ZipFile(zip_buffer, "w", zipfile.ZIP_DEFLATED) as zf:
            for idx, object_name in enumerate(paths, start=1):
                percent = int((idx / total) * 100)
                _update_progress(percent, f"Zipping {idx}/{total}: {object_name}", "PROCESSING")
                arc_name = object_name.split("/")[-1] or "file.bin"
                raw = _fetch_bytes(object_name)
                if export_format and export_format != "original":
                    try:
                        raw, arc_name = _convert_bytes(raw, arc_name, export_format)
                    except Exception as conv_err:
                        logger.warning(f"Conversion failed for {object_name}: {conv_err}; using original")
                if raw:
                    unique_name = arc_name
                    if unique_name in used_names:
                        stem, dot, ext = arc_name.rpartition(".")
                        counter = 1
                        while unique_name in used_names:
                            unique_name = f"{stem}_{counter}{dot}{ext}" if dot else f"{arc_name}_{counter}"
                            counter += 1
                    used_names.add(unique_name)
                    zf.writestr(unique_name, raw)
                    processed += 1

        if processed == 0:
            raise RuntimeError("No readable objects were found to include in the batch export ZIP")

        zip_bytes = zip_buffer.getvalue()
        export_key = f"exports/batch_{task_id}.zip"
        uploaded = upload_object(zip_bytes, export_key, content_type="application/zip")
        if not uploaded:
            raise RuntimeError(f"Failed to upload batch export archive to {export_key}")
        result = {
            "url": generate_url(export_key),
            "filename": f"batch_{task_id}.zip",
            "count": processed,
        }
        self.update_state(state="SUCCESS", meta=result)
        db = SessionLocal()
        try:
            db_task = db.query(Task).filter(Task.task_id == task_id).first()
            if db_task:
                db_task.status = "COMPLETED"
                db_task.progress = 100
                db.commit()
        finally:
            db.close()
        redis_client.publish(
            "task_updates",
            json.dumps({"task_id": task_id, "status": "COMPLETED", "progress": 100}),
        )
        logger.info(f"Batch export task {task_id} finished: {processed} file(s) -> {export_key}")
        return result
    except Exception as e:
        logger.error(f"Batch export task {task_id} failed: {e}")
        db = SessionLocal()
        try:
            db_task = db.query(Task).filter(Task.task_id == task_id).first()
            if db_task:
                db_task.status = "FAILED"
                db_task.error = str(e)
                db.commit()
        finally:
            db.close()
        redis_client.publish(
            "task_updates",
            json.dumps({"task_id": task_id, "status": "FAILED", "progress": 0, "error": str(e)}),
        )
        raise


def sanitize_archive_entry_name(file_path: str, fallback_id: int) -> str:
    """Sanitize a file path into a safe single filename without path separators or traversal (#106)."""
    if not file_path:
        return f"asset_{fallback_id}.bin"

    # Normalize backslashes (Windows-style) to forward slashes
    clean = str(file_path).replace("\\", "/")

    # Extract only the base filename
    base = os.path.basename(clean).strip()

    # Reject traversal tokens, hidden roots, or empty basenames
    if not base or base in (".", ".."):
        return f"asset_{fallback_id}.bin"

    return base


@celery.task(bind=True, name="app.tasks.export_assets_zip")
def export_assets_zip(self, asset_ids: list, include_derivatives: bool = True):
    """Zip the requested assets and their generated derivatives into a single archive.

    - Queries MediaAsset records for the given asset IDs.
    - If include_derivatives is True, finds any child assets where source_path
      matches any parent asset's file_path, excluding already-selected IDs.
    - Collects all bytes from storage.
    - Writes the zip to a temporary file on disk (preventing memory DoS).
    - Sanitizes archive entry names against zip-slip directory traversal attacks.
    - Skips missing derivative files gracefully, noting them in skipped entries.
    - Handles zero-byte/corrupt entries safely.
    - Uploads the resulting archive to MinIO at exports/export_{task_id}.zip.
    - Marks the Task record as COMPLETED with progress 100, or FAILED on error.
    - Captures traceback on failure and publishes progress updates to Redis.
    """
    import tempfile
    import zipfile

    task_id = self.request.id
    logger.info(
        f"Asset batch export task {task_id} started for {len(asset_ids)} asset(s), "
        f"include_derivatives={include_derivatives}"
    )

    def _update_progress(percent, status_text, db_status):
        self.update_state(
            state="PROGRESS",
            meta={"percent": percent, "status": status_text},
        )
        db = SessionLocal()
        try:
            db_task = db.query(Task).filter(Task.task_id == task_id).first()
            if db_task:
                db_task.status = db_status
                db_task.progress = percent
                db.commit()
        finally:
            db.close()
        redis_client.publish(
            "task_updates",
            json.dumps({"task_id": task_id, "status": db_status, "progress": percent}),
        )

    db = SessionLocal()
    try:
        parents = db.query(MediaAsset).filter(MediaAsset.id.in_(asset_ids)).all()
        parent_paths = [p.file_path for p in parents if p.file_path]

        selected_ids_set = set(asset_ids)
        children = []
        if include_derivatives and parent_paths:
            # Exclude already-selected IDs to prevent duplicate entries
            children = (
                db.query(MediaAsset)
                .filter(
                    MediaAsset.source_path.in_(parent_paths),
                    ~MediaAsset.id.in_(selected_ids_set),
                )
                .all()
            )
    finally:
        db.close()

    _update_progress(10, "Discovered assets and derivatives", "PROCESSING")

    with tempfile.NamedTemporaryFile(suffix=".zip", delete=False) as tmp_file:
        tmp_path = tmp_file.name

    processed = 0
    skipped_files = []
    used_arcnames = set()

    def _get_unique_arcname(base_name):
        if base_name not in used_arcnames:
            used_arcnames.add(base_name)
            return base_name
        name_parts = base_name.rsplit(".", 1)
        stem = name_parts[0]
        ext = f".{name_parts[1]}" if len(name_parts) > 1 else ""
        counter = 1
        while True:
            candidate = f"{stem}_{counter}{ext}"
            if candidate not in used_arcnames:
                used_arcnames.add(candidate)
                return candidate
            counter += 1

    try:
        with zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zf:
            total_items = len(parents) + len(children)
            current_step = 0

            # Process originals
            for parent in parents:
                current_step += 1
                percent = int((current_step / max(total_items, 1)) * 80) + 10
                _update_progress(
                    percent,
                    f"Zipping original {current_step}/{total_items}: {parent.title}",
                    "PROCESSING",
                )
                if not parent.file_path:
                    continue
                try:
                    data = get_object_bytes(parent.file_path)
                    if data is None:
                        data = b""
                    filename = sanitize_archive_entry_name(parent.file_path, parent.id)
                    arc_name = _get_unique_arcname(filename)
                    zf.writestr(arc_name, data)
                    processed += 1
                except Exception as read_err:
                    logger.warning(
                        f"Failed to read asset {parent.id} ({parent.file_path}): {read_err}"
                    )
                    skipped_files.append({"id": parent.id, "path": parent.file_path, "reason": str(read_err)})

            # Process derivatives
            for child in children:
                current_step += 1
                percent = int((current_step / max(total_items, 1)) * 80) + 10
                _update_progress(
                    percent,
                    f"Zipping derivative {current_step}/{total_items}: {child.title}",
                    "PROCESSING",
                )
                if not child.file_path:
                    continue
                try:
                    data = get_object_bytes(child.file_path)
                    if data is None:
                        data = b""
                    child_filename = sanitize_archive_entry_name(child.file_path, child.id)
                    arc_name = _get_unique_arcname(f"derivatives/{child_filename}")
                    zf.writestr(arc_name, data)
                    processed += 1
                except Exception as read_err:
                    logger.warning(
                        f"Skipping missing/unreadable derivative {child.id} ({child.file_path}): {read_err}"
                    )
                    skipped_files.append({"id": child.id, "path": child.file_path, "reason": str(read_err)})

        export_key = f"exports/export_{task_id}.zip"
        with open(tmp_path, "rb") as fh:
            uploaded = upload_object(fh, export_key, content_type="application/zip")
        if not uploaded:
            raise RuntimeError(f"Storage upload failed for {export_key}")

        download_url = generate_url(export_key)
        result = {
            "url": download_url,
            "download_url": download_url,
            "filename": f"export_{task_id}.zip",
            "count": processed,
            "skipped": skipped_files,
        }
        self.update_state(state="SUCCESS", meta=result)

        db = SessionLocal()
        try:
            db_task = db.query(Task).filter(Task.task_id == task_id).first()
            if db_task:
                db_task.status = "COMPLETED"
                db_task.progress = 100
                db.commit()
        finally:
            db.close()

        redis_client.publish(
            "task_updates",
            json.dumps({"task_id": task_id, "status": "COMPLETED", "progress": 100}),
        )
        logger.info(f"Asset batch export task {task_id} completed: {processed} file(s) -> {export_key}")
        return result

    except Exception as e:
        logger.error(f"Asset batch export task {task_id} failed: {e}")
        db = SessionLocal()
        try:
            db_task = db.query(Task).filter(Task.task_id == task_id).first()
            if db_task:
                db_task.status = "FAILED"
                db_task.error = str(e)
                db_task.error_type = categorize_error(str(e))
                db_task.traceback = traceback.format_exc()
                db.commit()
        finally:
            db.close()

        self.update_state(state="FAILURE", meta={"error": str(e)})
        redis_client.publish(
            "task_updates",
            json.dumps({"task_id": task_id, "status": "FAILED", "progress": 0, "error": str(e)}),
        )
        raise
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except Exception as rm_err:
                logger.warning(f"Failed to remove temporary export file {tmp_path}: {rm_err}")


# Isolated GPU task endpoint (#99, #102)
@celery.task(bind=True, name="app.tasks.process_gpu_task")
def process_gpu_task(self, model_id: str, payload: Optional[dict] = None):
    """Execute a local ML inference task on the isolated media.gpu queue."""
    req = getattr(self, "request", None)
    task_id = getattr(req, "id", None) or f"gpu-{int(time.time())}"
    logger.info(f"Processing GPU task {task_id} for model '{model_id}'")

    from app.ml.contracts import DegradedReason, make_degraded_response
    from app.ml.guard import vram_guard, VRAMRefusalError
    from app.ml.registry import INFERENCE_LOCK

    payload = payload or {}
    op = payload.get("op")

    if op == "image_to_video":
        from app.ml.video import run_local_image_to_video
        from app.storage import download_object

        source = payload.get("source")
        num_frames = payload.get("num_frames", 14)
        fps = payload.get("fps", 7)

        try:
            source_bytes = download_object(source) if source else None
            if not source_bytes:
                raise ValueError(f"Source image '{source}' not found or unreadable in storage")

            def progress_cb(percent: int, status_text: str):
                # 1. Update Celery state
                if hasattr(self, "update_state"):
                    self.update_state(
                        state="PROGRESS",
                        meta={"percent": int(percent), "status": str(status_text)},
                    )

                # 2. Publish to Redis Pub/Sub
                update_payload = {
                    "task_id": task_id,
                    "status": "PROCESSING",
                    "progress": int(percent),
                    "error": None,
                }
                redis_client.publish("task_updates", json.dumps(update_payload))

                # 3. Upsert Task row in Database
                db = SessionLocal()
                try:
                    db_task = db.query(Task).filter(Task.task_id == task_id).first()
                    if db_task:
                        db_task.status = "PROCESSING"
                        db_task.progress = int(percent)
                    else:
                        db_task = Task(
                            task_id=task_id,
                            name="image_to_video",
                            status="PROCESSING",
                            progress=int(percent),
                        )
                        db.add(db_task)
                    db.commit()
                except Exception as e:
                    logger.error(f"Failed to update task progress in DB for {task_id}: {e}")
                    db.rollback()
                finally:
                    db.close()

            db = SessionLocal()
            try:
                result = run_local_image_to_video(
                    source=source_bytes,
                    num_frames=num_frames,
                    fps=fps,
                    progress_cb=progress_cb,
                    db=db,
                    source_name=source,
                )
                # Final state update in DB
                db_task = db.query(Task).filter(Task.task_id == task_id).first()
                if result.get("status") == "COMPLETED":
                    if db_task:
                        db_task.status = "COMPLETED"
                        db_task.progress = 100
                        db_task.error = None
                    else:
                        db_task = Task(
                            task_id=task_id,
                            name="image_to_video",
                            status="COMPLETED",
                            progress=100,
                        )
                        db.add(db_task)
                    db.commit()

                    redis_client.publish(
                        "task_updates",
                        json.dumps({
                            "task_id": task_id,
                            "status": "COMPLETED",
                            "progress": 100,
                            "error": None,
                        }),
                    )
                elif result.get("degraded"):
                    err_msg = result.get("message") or result.get("reason") or "Local GPU refused the video job."
                    if db_task:
                        db_task.status = "FAILED"
                        db_task.error = err_msg
                    else:
                        db_task = Task(
                            task_id=task_id,
                            name="image_to_video",
                            status="FAILED",
                            progress=0,
                            error=err_msg,
                        )
                        db.add(db_task)
                    db.commit()

                    redis_client.publish(
                        "task_updates",
                        json.dumps({
                            "task_id": task_id,
                            "status": "FAILED",
                            "progress": 0,
                            "error": err_msg,
                            "degraded": True,
                            "reason": result.get("reason"),
                        }),
                    )
                return result
            finally:
                db.close()

        except Exception as e:
            logger.error(f"Error executing GPU task {task_id}: {e}")
            db = SessionLocal()
            try:
                db_task = db.query(Task).filter(Task.task_id == task_id).first()
                if db_task:
                    db_task.status = "FAILED"
                    db_task.error = str(e)
                else:
                    db_task = Task(
                        task_id=task_id,
                        name="image_to_video",
                        status="FAILED",
                        progress=0,
                        error=str(e),
                    )
                    db.add(db_task)
                db.commit()
            except Exception as dbe:
                logger.error(f"Failed to record FAILED status in DB for {task_id}: {dbe}")
                db.rollback()
            finally:
                db.close()

            redis_client.publish(
                "task_updates",
                json.dumps({
                    "task_id": task_id,
                    "status": "FAILED",
                    "progress": 0,
                    "error": str(e),
                }),
            )
            raise e

    try:
        with INFERENCE_LOCK:
            try:
                admission = vram_guard.check_vram(model_id)
            except VRAMRefusalError as e:
                logger.warning(f"GPU task {task_id} refused by VRAM guard: {e}")
                return e.to_degraded_response().model_dump()
            except KeyError:
                # Defense in depth: never let an uncaught KeyError flip the Celery task to
                # FAILURE instead of returning the Decision #3 degraded contract.
                logger.warning(f"GPU task {task_id} requested unknown model '{model_id}'")
                return make_degraded_response(
                    reason=DegradedReason.MODEL_NOT_FOUND.value,
                    message=f"Model '{model_id}' is not registered in ModelRegistry",
                    model_id=model_id,
                ).model_dump()

            return {
                "status": "SUCCESS",
                "task_id": task_id,
                "model_id": model_id,
                "admitted": True,
                "admission": admission,
                "message": f"Scaffold GPU task admitted for {model_id}",
            }
    except Exception as lock_err:
        logger.warning(f"GPU task {task_id} could not acquire inference lock: {lock_err}")
        return make_degraded_response(
            reason=DegradedReason.NO_GPU.value,
            message=f"GPU admission lock acquisition failed: {lock_err}",
            model_id=model_id,
        ).model_dump()

