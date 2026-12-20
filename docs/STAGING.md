# Staging server (AWS Free-plan EC2 in Sydney, Docker Compose, HTTPS)

One small Ubuntu server runs the app and Caddy (automatic HTTPS). Images come from ghcr.io, settings and
secrets from SSM Parameter Store, access is through Session Manager (no SSH port). Only the Terraform and
the parameter store are AWS-specific, so the same files run on any Linux VPS.

NOTE: this account can only create resources in ap-southeast-2 (Sydney). Before using terraform or aws commands:
  PowerShell:  $env:TF_VAR_aws_region = "ap-southeast-2"; aws configure set region ap-southeast-2

## Automatic deploys
Merge to main -> CI -> Release image (build, scan, sign, push) -> Deploy to staging (SSM runs deploy.sh).
Needs three repository variables (Settings > Secrets and variables > Actions > Variables):
  AWS_DEPLOY_ROLE_ARN   terraform output deploy_role_arn
  AWS_REGION            ap-southeast-2
  STAGING_INSTANCE_ID   terraform output instance_id
The deploy job is skipped while STAGING_INSTANCE_ID is empty. A failed deploy rolls back by itself.

## Manual deploy (browser terminal: EC2 > instance > Connect > Session Manager)
  sudo /opt/rqa/deploy.sh sha-<12 characters of a published image tag>

## Day to day (server terminal)
  sudo /opt/rqa/dc ps                       containers and health
  sudo /opt/rqa/dc logs --tail 100 app      app logs
  sudo /opt/rqa/dc logs --tail 50 caddy     HTTPS / proxy logs
  Change a setting: update the parameter in SSM, then redeploy the current tag.
  Reset a staff password: sudo docker exec $(sudo docker ps -qf name=app) node scripts/reset-password.js EMAIL 'NEWPASSWORD'
  Run ONE command at a time in the browser terminal (pasting several can scramble them).

## Parameters (all under /rqa/staging/, SecureString)
APP_URL, DOMAIN, ADMIN_NAME, ADMIN_EMAIL, ADMIN_PASSWORD (12+ chars), APP_SECRET (32+ chars),
METRICS_TOKEN (24+ chars), SEED_DEMO_DATA, ALLOW_DEMO_PAYMENTS, TIMEZONE.
Optional: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET (TEST keys on staging).
Use letters, digits and - _ . ! only. ADMIN_EMAIL/ADMIN_PASSWORD are used only when the database is empty.

## Remove everything
  terraform destroy in infra/staging (keep infra/bootstrap: it owns the GitHub OIDC provider).
