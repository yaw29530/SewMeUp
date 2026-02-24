# Capacitor Mobile Setup

This project is configured to run inside Capacitor as a mobile app wrapper.

## What is configured

- Capacitor initialized with app id: `com.sewmeup.app`
- Android platform added in `auth-app/android`
- Capacitor points WebView to your running local server:
  - `http://10.0.2.2:3000` (Android emulator -> host machine localhost)

## Run on Android emulator

1. Start your Node server:
   - `npm run dev` or `npm start`
2. Sync Capacitor:
   - `npm run cap:sync`
3. Open Android Studio:
   - `npm run cap:android`
4. Run the app on emulator.

## Run on real Android phone

1. Put phone and computer on same Wi-Fi.
2. Find your computer LAN IP, e.g. `192.168.1.20`.
3. In `capacitor.config.json`, change:
   - `"url": "http://10.0.2.2:3000"`
   - to `"url": "http://<YOUR_LAN_IP>:3000"`
4. Start server: `npm start`
5. Sync and run:
   - `npm run cap:sync`
   - `npm run cap:android`

## Before production

- Deploy backend over HTTPS.
- Change `server.url` to your HTTPS domain.
- Set `"cleartext": false`.
