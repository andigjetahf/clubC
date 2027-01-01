# clubC — Klubet, Materialet, Projektet & MinIO Uploads (CT 145 — 192.168.200.45:4003)

Shërbimi kryesor i domenit për **vitet shkollore**, **klubet**, **regjistrimin anti-race (`FOR UPDATE`)**, **modulet & materialet mësimore** (`school_public`, `club_only`, `draft`, `scheduled`), **projektet individuale/në grup (2–5 nxënës)**, **dorëzimet e versionuara (`v1`, `v2`, ...)**, **vlerësimet**, **ngarkimin 2-fazor me Presigned URLs në MinIO** dhe **worker-in BullMQ (Redis DB 0)**.

## Konfigurimi & Ngritja

```bash
cp .env.example .env
# Plotesoni DATABASE_URL (club_user), REDIS_URL (DB 0), AUTH_REDIS_URL (DB 2),
# S3_ACCESS_KEY/S3_SECRET_KEY (clubc-app-policy), INTERNAL_SERVICE_TOKEN
docker compose up -d --build
```

## Integrimet e Brendshme

- **JWT & Revokim**: Verifikon `access_token` lokalisht përmes `/.well-known/jwks.json` të `authC` + kontroll real-time të revokimit në **Redis DB 2**.
- **`routeC` (SSOT)**: Çdo kontroll lejeje dhe `Archived Guard` (`409 CLUB_ARCHIVED`) kalon në `POST /internal/rbac/check`; ndryshimet e anëtarësimit dhe rolit `Koordinator_Klubi` sinkronizohen me `PUT/DELETE /internal/rbac/clubs/:clubId/assignments/:userId`.
- **`backendC`**: Lexon cilësimet dinamike (`max_clubs_per_student`, `max_upload_size_mb`, `allowed_upload_extensions`, `default_project_team_min/max`) me cache 60s dhe fallback të sigurt; dërgon njoftime via `POST /internal/notifications/dispatch` dhe evente audit via `POST /internal/audit-logs`.
- **`authC`**: Pasuron listat e anëtarëve, kërkesave, ekipeve dhe vlerësimeve përmes `GET /internal/users/batch`.
- **MinIO (`storageC`)**:
  - `s3Internal` (`http://192.168.200.46:9000`) për `HeadBucket`, `HeadObject` dhe pastrim.
  - `s3PublicSigner` (`https://storage.klubet.harryfultz.local`) për Presigned PUT (`15 min`) dhe Presigned GET (`5 min`) të lidhur me `VersionId`.

## Worker-i BullMQ (Redis DB 0)

Aktivizohet automatikisht kur `WORKER_ENABLED=true` (në nisjen e serverit):
1. **`publish-scheduled-materials`** (çdo 1 min): publikon materialet `scheduled` kur `publish_at <= NOW()` dhe njofton anëtarët aktivë.
2. **`cleanup-pending-uploads`** (çdo 15 min): pastron objektet e papërfunduara në MinIO dhe shënon `upload_status = 'failed'` për rekordet `pending` më të vjetra se 1 orë.

## Endpoints Kryesorë

- **Vite Shkollore**: `GET/POST /api/v1/academic-years` · `POST /:id/activate` · `POST /:id/archive`
- **Klube & Anëtarë**: `GET/POST /api/v1/clubs` (`mine=true`, `academic_year_id`, `category`, `status`, `q`/`search`) · `GET/PATCH /api/v1/clubs/:clubId` · `POST /:clubId/archive` · `POST /:clubId/join` · `GET/POST/DELETE /:clubId/members(/:userId)` · `PATCH /:clubId/members/:userId/role` · `GET /:clubId/enrollment-requests` · `POST /:clubId/enrollment-requests/:reqId/review`
- **Module & Materiale**: `GET/POST /api/v1/clubs/:clubId/modules` · `PATCH/DELETE /api/v1/modules/:moduleId` · `GET/POST /api/v1/clubs/:clubId/materials` · `GET/PATCH/DELETE /api/v1/materials/:materialId` · `GET /api/v1/materials/:materialId/download`
- **Projekte, Ekipe, Dorëzime & Vlerësime**: `GET/POST /api/v1/clubs/:clubId/projects` · `GET/PATCH /api/v1/projects/:projectId` · `POST/DELETE /:projectId/members(/:userId)` · `POST/DELETE /:projectId/links(/:linkId)` · `GET/POST /:projectId/submissions` · `GET /api/v1/submissions/:submissionId` · `POST /:submissionId/submit` · `POST /:submissionId/evaluations`
- **Uploads & Versione MinIO**: `POST /api/v1/uploads/initiate` · `POST /api/v1/uploads/:fileId/complete` · `GET /api/v1/files/:fileId/versions` · `GET /api/v1/files/:fileId/download?versionId=...`
- **[Internal — `X-Internal-Service-Token`]**:
  - `GET /internal/users/:userId/active-clubs`
  - `GET /internal/stats/overview` · `GET /internal/stats/clubs` · `GET /internal/stats/academic-years/:yearId`
- `GET /healthz`, `GET /readyz` *(PG + Redis DB 0 & DB 2 + MinIO `HeadBucket`)*
