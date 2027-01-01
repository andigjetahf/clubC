import path from 'node:path';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env.js';
import { s3Internal, s3PublicSigner } from './clients.js';
import { AppError } from './errors.js';

export function sanitizeFilename(filename: string): string {
  const base = path.posix.basename(filename.replace(/\\/g, '/'));
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/_+/g, '_');
  const trimmed = cleaned.replace(/^\.+/, '');
  return (trimmed || 'file').slice(0, 180);
}

export function extractFileExtension(filename: string): string {
  const base = path.posix.basename(filename.replace(/\\/g, '/'));
  const idx = base.lastIndexOf('.');
  if (idx <= 0 || idx === base.length - 1) {
    return '';
  }
  return base.slice(idx + 1).toLowerCase();
}

export function validateUploadFile(
  filename: string,
  sizeBytes: number,
  maxSizeMb: number,
  allowedExtensions: string[],
): { safeFilename: string; extension: string } {
  const maxBytes = maxSizeMb * 1024 * 1024;
  if (sizeBytes <= 0 || sizeBytes > maxBytes) {
    throw new AppError(
      413,
      'FILE_TOO_LARGE',
      `File exceeds the maximum allowed size of ${maxSizeMb} MB.`,
      { max_bytes: maxBytes, size_bytes: sizeBytes },
    );
  }

  const extension = extractFileExtension(filename);
  const allowedLower = new Set(allowedExtensions.map((e) => e.toLowerCase()));
  if (!extension || !allowedLower.has(extension)) {
    throw new AppError(
      400,
      'DISALLOWED_FILE_TYPE',
      `File extension '.${extension || 'none'}' is not permitted.`,
      { allowed_extensions: Array.from(allowedLower) },
    );
  }

  return { safeFilename: sanitizeFilename(filename), extension };
}

export function buildStorageObjectKey(input: {
  ownerType: 'material' | 'submission' | 'school_material' | 'club_report' | 'purchase_order';
  academicYearCode?: string | null;
  clubId?: string | null;
  containerId: string; // module_id per material/school_material, project_id per submission, report_id per club_report, order_id per purchase_order
  logicalFileKey: string;
  safeFilename: string;
}): string {
  // Shtresa 1 (Bazat Didaktike te Pergjithshme) nuk ka club_id dhe ruhet ne prefiksin e dedikuar school-basics/
  if (input.ownerType === 'school_material') {
    return `school-basics/${input.containerId}/${input.logicalFileKey}/${input.safeFilename}`;
  }
  const safeYear = (input.academicYearCode ?? 'general').replace(/[^a-zA-Z0-9_-]/g, '_');
  if (input.ownerType === 'club_report') {
    return `club-reports/${safeYear}/${input.clubId}/${input.containerId}/${input.logicalFileKey}/${input.safeFilename}`;
  }
  if (input.ownerType === 'purchase_order') {
    return `purchase-orders/${safeYear}/${input.clubId}/${input.containerId}/${input.logicalFileKey}/${input.safeFilename}`;
  }
  const prefix = input.ownerType === 'material' ? 'materials' : 'projects';
  return `${prefix}/${safeYear}/${input.clubId}/${input.containerId}/${input.logicalFileKey}/${input.safeFilename}`;
}

export async function signPresignedPutUrl(input: {
  bucket: string;
  objectKey: string;
  contentType: string;
  expiresInSeconds?: number;
}): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: input.bucket,
    Key: input.objectKey,
    ContentType: input.contentType,
  });
  return getSignedUrl(s3PublicSigner, command, {
    expiresIn: input.expiresInSeconds ?? env.PRESIGNED_PUT_TTL_SECONDS,
  });
}

export async function signPresignedGetUrl(input: {
  bucket: string;
  objectKey: string;
  versionId?: string | null;
  downloadFilename: string;
  expiresInSeconds?: number;
}): Promise<string> {
  const safeName = sanitizeFilename(input.downloadFilename);
  const command = new GetObjectCommand({
    Bucket: input.bucket,
    Key: input.objectKey,
    ...(input.versionId ? { VersionId: input.versionId } : {}),
    ResponseContentDisposition: `attachment; filename="${safeName}"`,
  });
  return getSignedUrl(s3PublicSigner, command, {
    expiresIn: input.expiresInSeconds ?? env.PRESIGNED_GET_TTL_SECONDS,
  });
}

export async function headStoredObject(bucket: string, objectKey: string): Promise<{
  contentLength: number;
  contentType: string | null;
  versionId: string | null;
  etag: string | null;
}> {
  const head = await s3Internal.send(
    new HeadObjectCommand({ Bucket: bucket, Key: objectKey }),
  );
  return {
    contentLength: head.ContentLength ?? 0,
    contentType: head.ContentType ?? null,
    versionId: head.VersionId ?? null,
    etag: head.ETag ?? null,
  };
}

export async function deleteStoredObjectQuietly(
  bucket: string,
  objectKey: string,
): Promise<void> {
  try {
    await s3Internal.send(new DeleteObjectCommand({ Bucket: bucket, Key: objectKey }));
  } catch {
    // Injorojme 404/NoSuchKey gjate pastrimit te pending uploads
  }
}
