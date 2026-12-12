# Galaxia i-Fest website

A responsive Node.js website for Galaxia i-Fest with a local JSON database, admin dashboard, event-specific registration forms, a separate Core Members page, and optional Google Sheets sync.

## Requirements

- Node.js 18 or newer
- No npm packages are required; the app uses Node.js built-in modules.

## Run locally

1. Extract the ZIP.
2. Open the `galaxia-node-site` folder in a terminal.
3. Run `npm start`.
4. Open `http://localhost:3000`.
5. Admin: `http://localhost:3000/admin`.
6. Core Members: `http://localhost:3000/members`.

The previously shipped default admin password is disabled. Configure `ADMIN_PASSWORD` with a unique password of at least 12 characters before signing in or accepting registrations. On startup, the server replaces a legacy default password with this value. The site stores a salted scrypt password hash, not the plain password.

## Admin features

- Add, edit and delete events.
- Add a custom registration form per event.
- Custom fields: one label per line. Add `*` at the end to make a field required.
- Dropdown syntax: `Program [select: Football, Cricket, Dance]*`.
- Choose **Free** or **Paid** registration for each event.
- For paid registration, enter the amount and a real HTTPS payment page URL supplied by the organiser. The site records the registration, then redirects the participant to that external page. This project does not itself process or verify payments.
- Manage Core Members. Public profiles are shown only on `/members` and only when saved in the database.
- Manage FAQs, view registrations, update registration status and export CSV.
- Edit hero and college information, configure Google Sheets sync, and change the admin password.

## Google Sheets connection

The project includes `google-sheets/Code.gs`.

1. Create a Google Sheet.
2. In the sheet, open **Extensions → Apps Script**.
3. Replace the editor contents with `google-sheets/Code.gs` from this project and save.
4. In Apps Script **Project Settings → Script Properties**, add `GALAXIA_TOKEN` and set it to a long random value. Keep it private.
5. Deploy as a **Web app**, choose **Execute as: Me**, and choose an access option allowed by your Google account / Workspace policy. The endpoint checks the token before writing.
6. Copy the deployed Web App URL.
7. In the website admin, open **Website & Google Sheets**, paste the Web App URL and the exact same token, then save.
8. Deploy the current script as a new version and use its Web App URL. Each event receives its own tab, keyed by event ID; older `Registrations` tabs are left untouched for manual review. Existing events can be saved again in the admin to create their tabs.

The website stores each registration in `data/db.json` first. If Google Sheets is temporarily unavailable, the form displays a warning and administrators can use **Retry Sheets**. Event or registration deletion is blocked if Sheets cannot confirm it. The local JSON file requires persistent storage; it is not suitable for an ephemeral serverless deployment.

## Data and uploads

- JSON database: `data/db.json`
- Uploaded event/member images: `uploads/`
- Apps Script integration: `google-sheets/Code.gs`

Back up `data/db.json` and `uploads/` regularly. Do not commit or publicly share the Google Sheets token or the database file.

## Production notes

- Set a strong admin password before deployment.
- Use HTTPS and a secure reverse proxy in production.
- Use a persistent disk for `data/` and `uploads/`; ephemeral hosting filesystems will lose data on redeploy.
- Configure a real payment provider/payment page before publishing any paid event. Payment confirmation must be checked in the provider dashboard; this site currently marks paid registrations as Pending.
- Add a privacy notice and collect only participant details needed by the event team. Ensure the college/event organisers approve the form fields and data retention policy.
# web-scct
# web-scct.
# dgs
# Mod-Manager
# scctweb
# ommmsds
# scctpayment
# web-scct
# all-done
