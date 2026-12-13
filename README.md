# RarevoAtt Backend

NestJS + PostgreSQL (Prisma) API for the RarevoAtt attendance platform.

- REST under `/api`, WebSocket (socket.io) at `/ws` for live dashboard updates
- Admin + employee JWT auth, role/office-scoped permissions, bcrypt hashes, audit log
- Geofence (lat/lng/radius) verification, selfie upload to private storage with retention purge
- Auto absence marking, late/half-day/overtime, check-out reminders (cron)
- Excel/PDF export, leave & holidays, FCM push (optional)
- App updates: `GET /api/app/latest?platform=ANDROID&build=N`, `GET /api/app/download/android`, CI upload `POST /api/app/releases/ci`

## Run
```
cp .env.example .env   # fill in secrets
npm ci && npx prisma migrate deploy && npm run seed && npm run start:dev
```
Production runs via Docker; see `deploy/` in this repo.
