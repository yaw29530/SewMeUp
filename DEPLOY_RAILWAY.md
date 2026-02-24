# Deploy SewMeUp on Railway

## 1) Push code to GitHub
- Commit your latest changes.
- Push the repo to GitHub.

## 2) Create Railway project
- In Railway: `New Project` -> `Deploy from GitHub repo`.
- Select this repository.
- Set **Root Directory** to: `auth-app`.

## 3) Add persistent storage
- In Railway project, add a **Volume**.
- Mount path: `/data`.
- This keeps uploads and DB data after restarts.

## 4) Set environment variables
Add these in Railway Variables:

- `NODE_ENV=production`
- `DATA_DIR=/data`
- `SESSION_SECRET=<long-random-secret>`
- `ADMIN_EMAIL=<your-admin-email>`
- `ADMIN_PASSWORD=<strong-admin-password>`
- `SMTP_HOST=<smtp-host>`
- `SMTP_PORT=587`
- `SMTP_SECURE=false`
- `SMTP_USER=<smtp-username>`
- `SMTP_PASS=<smtp-password>`
- `SMTP_FROM=SewMeUp <no-reply@yourdomain.com>`

Optional:
- `GOOGLE_MAPS_API_KEY`
- `RECAPTCHA_SITE_KEY`
- `RECAPTCHA_SECRET_KEY`
- `TWILIO_ACCOUNT_SID`
- `TWILIO_AUTH_TOKEN`
- `TWILIO_SMS_FROM`
- `TWILIO_WHATSAPP_FROM`

## 5) Deploy
- Railway will run `npm install` and `npm start`.
- Open the generated Railway URL after deploy succeeds.

## Notes
- `PORT` is provided by Railway automatically.
- Session cookies are already production-safe in server config.
- Uploads are served from `/uploads` and stored in `/data/uploads`.
