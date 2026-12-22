# WhatsApp alerts for Instagram replies

When a company replies to one of our pages on Instagram, the server sends a WhatsApp message to
the numbers in `WHATSAPP_ALERT_TO`: who replied, to which page, what they said, and a link to the
conversation. Our own messages never alert. Runs every 2 minutes on the server
(`src/notify/replyAlerts.ts`); dormant until configured.

How fast: a reply is alerted once the reply sweep on the Mac has recorded it (it reads inboxes
every 30 minutes, and before every follow-up), then within 2 minutes.

## 1. A WhatsApp Business number on the business's Meta account

business.facebook.com → WhatsApp Manager (or developers.facebook.com → your app → add the
"WhatsApp" product). Add a phone number that is NOT already used in the WhatsApp app on a phone.
Note its **Phone number ID** (a long number shown under API Setup).

## 2. A permanent token

Business Settings → Users → System users → (the existing system user, or add one) → Generate
token → choose the app → permissions `whatsapp_business_messaging` and
`whatsapp_business_management` → never expires. Assign the WhatsApp account to that system user.

## 3. The message template — must be approved before anything sends

WhatsApp Manager → Message templates → Create:

- Category: **Utility**
- Name: **reply_alert**
- Language: **English (US)** (code `en_US` — set `WHATSAPP_TEMPLATE_LANG="en_US"`)
- Body (four variables, exactly in this order):

```
New reply on Instagram. {{1}} replied to our page {{2}}: "{{3}}". Open the conversation: {{4}} and reply from Instagram.
```

Meta refuses a body that starts or ends with a variable, hence the closing words. The language
chosen here must match `WHATSAPP_TEMPLATE_LANG` (`en` for "English", `en_US` for "English (US)").

Sample values for the review: `Crocs India (@crocsindia)`, `@bollywoodchronicle`,
`Hi, please share your rate card`, `https://www.instagram.com/direct/inbox/`.

## 4. On the server

Add to `/opt/ds-sales-agent/.env` (never paste the token into chat):

```
WHATSAPP_TOKEN="..."
WHATSAPP_PHONE_NUMBER_ID="..."
WHATSAPP_ALERT_TO="91XXXXXXXXXX"
WHATSAPP_APP_SECRET="..."   # only if the app has "Require app secret" on
```

If a call answers "API calls from the server require an appsecret_proof argument", the app has
"Require app secret" on: add the App Secret (developers.facebook.com → the app → App settings →
Basic). The alerts then send `appsecret_proof` = HMAC-SHA256(token, secret) with every call.

More than one recipient: comma-separated. Then:

```
pm2 restart ds-sales-worker --update-env
pnpm ig:whatsapp-test
```

The test sends one sample alert. The first real pass starts from "now" — earlier replies are not
re-sent. Turn alerts off by removing the three lines and restarting the worker.


## Email alerts too (22 Dec 2026)

The same alert can go by email, through an ordinary mailbox over SMTP. Set on the server's `.env`:

```
SMTP_HOST="smtp.gmail.com"
SMTP_PORT=465
SMTP_USER="the-sending-mailbox@digitalsukoon.com"
SMTP_PASS="<an App Password for that mailbox — never the real password>"
EMAIL_ALERT_TO="kapil@digitalsukoon.com"
```

Then `pm2 restart ds-sales-worker` and test with `pnpm ig:email-test`. Either channel alone is
enough; an alert counts as sent when at least one channel accepted it.


## Daily report (sent and replied)

Every day at 23:05 IST the server worker sends a report: messages sent that day, replies found
that day, both per page, who replied with a link, and how many drafts are waiting.

- **Email**: goes to `EMAIL_ALERT_TO` automatically — nothing new to set up.
- **WhatsApp**: needs a second template, because Meta only allows approved templates.
  Create it in WhatsApp Manager (category Utility, language English, name e.g. `daily_report`):

  ```
  Daily report for {{1}}: {{2}} messages sent and {{3}} replies received. Details are in your email.
  ```

  Sample values: `22 Dec`, `47`, `3`. Once approved, add `WHATSAPP_REPORT_TEMPLATE="daily_report"`
  to the server's `.env` and restart the worker.

Check it any time: `pnpm ig:daily-report` (prints, sends nothing), `--send` to send it now,
`--date 2026-12-21` for another day.
