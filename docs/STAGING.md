# Staging server (AWS Free-plan EC2, Docker Compose, HTTPS)

One small Ubuntu server runs the app and Caddy (automatic HTTPS). Images come from ghcr.io, settings and
secrets from SSM Parameter Store, access is through Session Manager (no SSH port). Nothing here is
AWS-specific except the Terraform and the parameter store, so the same files run on any Linux VPS.

## Order of work
1. Merge this pack into `main` (deploy/server/ must exist on main: the server downloads it).
2. `cd infra/staging; terraform init; terraform plan; terraform apply`
3. Put settings into Parameter Store (see below), using the `hostname` output.
4. Console: EC2 > the instance > Connect > Session Manager. Then:
   `sudo tail -n 3 /var/log/rqa-bootstrap.log` (expect "bootstrap complete"), then
   `sudo /opt/rqa/deploy.sh sha-<12 characters from the Release image run>`
5. Open `https://<hostname>/order` and `https://<hostname>/admin`.

## Parameters (all under /rqa/staging/, type SecureString)
APP_URL, DOMAIN, ADMIN_NAME, ADMIN_EMAIL, ADMIN_PASSWORD (12+ chars), APP_SECRET (32+ chars),
METRICS_TOKEN (24+ chars), SEED_DEMO_DATA, ALLOW_DEMO_PAYMENTS, TIMEZONE.
Optional: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET (use TEST keys on staging).
Use hex or plain characters in values (no spaces, quotes or #).

## Day to day
- Deploy a new version: `sudo /opt/rqa/deploy.sh sha-<tag>`  (rolls back by itself if it does not turn healthy)
- Logs: `cd /opt/rqa && sudo docker compose logs -f --tail 100 app`
- Change a setting: update the parameter, then redeploy the current tag.
- Remove everything: `terraform destroy` in infra/staging.
