# Lumora monitoring and incident runbook

## What is monitored

- HTTP 5xx responses, including errors returned directly by controllers.
- MongoDB disconnects and failed database requests.
- Unhandled promise rejections and uncaught process exceptions.
- Background order-job failures and missed successful job cycles.
- Backend resident memory pressure (default warning threshold: 420 MB; override with `MEMORY_ALERT_MB`).
- Paid orders left in `PENDING_PAYMENT` or `CANCELLED` state.
- Checkout payments still pending more than 60 minutes. This is an alert only: do not mark a payment failed without checking Paystack.
- Refunds marked `needs_attention` or `pending_review` and seller payouts marked `needs_review`.

Monitoring checks run every five minutes while the backend process is awake. The checks are read-only: they never change payment, refund, payout, stock or order state.

## Alerts

- Every new incident creates an in-app notification for admin accounts.
- Email alerts use the existing Brevo mailer. Set `ADMIN_ALERT_EMAIL` on the Render backend service to one or more comma-separated administrator inboxes. `BREVO_API_KEY` and `MAIL_FROM_EMAIL` must also be configured.
- Repeated events are grouped by fingerprint. Email/in-app alerts are throttled to at most once per fingerprint every 15 minutes.
- A request ID is returned in the `X-Request-Id` header and included in server-error responses for support investigations.

## Incident workflow

1. Open Dashboard → System health.
2. Acknowledge the incident or move it to Investigating. This assigns it to the administrator taking ownership.
3. Check the technical details, relevant order/payment/payout screen and Render application logs. For Paystack, verify the transaction with Paystack before changing any financial state.
4. Resolve only after the underlying issue is fixed. A resolution note of at least eight characters is required.
5. Monitoring automatically resolves known conditions when the database, order jobs, stale payment queue, refund queue or payout review queue recovers. Automatic recovery is also written to the audit log.

Audit history is read-only. Incident status changes are separately audited.

## Retention

- New admin, security, warning, critical and financial audit events: five calendar years.
- Other new audit activity: two calendar years.
- Resolved incidents: two calendar years after resolution. Open incidents do not expire.
- Legacy audit documents without `expiresAt` are intentionally preserved; the TTL index only applies to documents with an explicit expiry date.
- TTL cleanup is asynchronous and MongoDB may remove expired documents after the expiry time, not at an exact second.
- Runtime stdout/stderr remains in Render's log system; it is not copied into MongoDB. Render controls platform log retention separately.

Retention periods are an operational starting policy and should be checked against applicable Ghanaian tax, consumer-protection, privacy and dispute-retention requirements before production trading at scale.

## Deployment and uptime caveat

`GET /healthz` returns 200 only when MongoDB is connected and 503 otherwise. Configure the Render service health-check path as `/healthz`. The Render service is currently on the Free plan; when that instance sleeps, in-process five-minute checks are paused. Add an external uptime monitor (for example UptimeRobot or Better Stack) to ping `https://lumora-backend-1-vfod.onrender.com/healthz` every five minutes and send an independent alert if it stops responding. Do not use a health-check ping as proof that payment webhooks or background jobs are functioning; use this admin incident page as well.
