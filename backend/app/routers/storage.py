"""MinIO / S3 object storage endpoints."""

import logging
from typing import Optional

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.deps import get_db
from app.models import MediaAsset
from app.services.embedding import get_embedding
from app.schemas import BatchExportIn, BatchExportOut
from app.storage import (
    delete_object,
    generate_url,
    list_workspace_files,
    upload_object,
)
from app.tasks import export_batch_zip

logger = logging.getLogger(__name__)

router = APIRouter(tags=["storage"])


@router.post("/api/storage/upload")
async def upload_file(
    file: UploadFile = File(...),
    folder: str = Query("", description="Folder directory location to upload into"),
    db: Session = Depends(get_db),
):
    """Upload media binary content directly into local MinIO storage."""
    file_bytes = await file.read()

    # Clean the folder path and append filename
    folder_prefix = folder.strip("/")
    if folder_prefix:
        object_name = f"{folder_prefix}/{file.filename}"
    else:
        object_name = file.filename

    logger.info(f"Uploading file {file.filename} to S3 Key: {object_name}")

    # Upload binary content using helper
    success = upload_object(file_bytes, object_name, content_type=file.content_type)
    if not success:
        raise HTTPException(status_code=500, detail="Failed to upload file to Minio storage")

    # Record in database
    try:
        embedding = await run_in_threadpool(get_embedding, file.filename)
        asset = MediaAsset(
            title=file.filename,
            file_path=object_name,
            file_size=len(file_bytes),
            content_type=file.content_type or "application/octet-stream",
            duration=0.0,
            embedding=embedding,
        )
        db.add(asset)
        db.commit()
        try:
            from app.tasks import generate_media_embedding
            generate_media_embedding.delay(asset.id)
        except Exception as celery_err:
            logger.error(f"Failed to schedule embedding task for asset {asset.id}: {celery_err}")

        # Embedded subtitle track extraction offloaded to background Celery worker (#109)
        is_video = (file.content_type and file.content_type.startswith("video/")) or any(
            (file.filename or "").lower().endswith(ext)
            for ext in (".mp4", ".mkv", ".mov", ".webm", ".avi")
        )
        if is_video:
            try:
                from app.tasks import extract_media_subtitles
                extract_media_subtitles.delay(asset.id)
            except Exception as sub_err:
                logger.warning(f"Failed to dispatch subtitle extraction for asset {asset.id}: {sub_err}")
    except Exception as e:
        logger.error(f"Failed to save asset to db: {e}")
        db.rollback()

    return {
        "message": "File uploaded successfully",
        "filename": file.filename,
        "path": object_name,
        "url": generate_url(object_name),
    }


@router.get("/api/storage/list")
def list_files(
    prefix: Optional[str] = Query("", description="Directory folder path to inspect"),
):
    """Retrieve full catalog list of objects (files and directories) inside S3 bucket."""
    return list_workspace_files(prefix)


@router.delete("/api/storage/delete")
def delete_file(
    path: str = Query(..., description="Absolute key of the object to delete"),
    db: Session = Depends(get_db),
):
    """Delete an object from MinIO and remove its MediaAsset database record(s)."""
    success = delete_object(path)
    if not success:
        raise HTTPException(status_code=500, detail="Failed to delete object from S3 storage")

    try:
        assets = db.query(MediaAsset).filter(MediaAsset.file_path == path).all()
        for asset in assets:
            # Remove any subtitle objects referenced by tracks before deleting the row
            for track in getattr(asset, "subtitles", []) or []:
                if getattr(track, "file_path", None):
                    delete_object(track.file_path)
            db.delete(asset)
        # Clear dangling source_path pointers on derivative children
        db.query(MediaAsset).filter(MediaAsset.source_path == path).update(
            {MediaAsset.source_path: None}, synchronize_session=False
        )
        db.commit()
    except Exception as db_err:
        logger.error(f"Failed to clean DB rows for deleted object '{path}': {db_err}")
        db.rollback()

    return {"message": f"Successfully deleted object matching key: {path}"}


@router.post("/api/storage/create-folder")
def create_folder(
    folder_path: str = Query(..., description="Virtual directory structure path to create"),
):
    """Simulate filemanager folder creation by creating empty directory suffix object."""
    clean_path = folder_path.strip().strip("/")
    if not clean_path or not clean_path.strip():
        raise HTTPException(status_code=400, detail="Invalid folder path")

    # S3 folders are virtual, represented as keys ending with '/'
    dir_key = f"{clean_path}/"
    success = upload_object(b"", dir_key, content_type="application/x-directory")
    if not success:
        raise HTTPException(status_code=500, detail="Failed to create directory folder structure")
    return {"message": "Folder directory structure created successfully", "path": dir_key}


@router.post("/api/storage/download-batch", response_model=BatchExportOut)
def download_batch(payload: BatchExportIn):
    """Dispatch a background Celery job that zips the requested objects into one archive."""
    task = export_batch_zip.delay(payload.paths, payload.format)
    return BatchExportOut(
        message="Batch export initiated successfully",
        task_id=task.id,
        status=task.status,
    )
