# Phase 1 setup: Git workflow, CI gates, signed images in ECR

Follow in order. Every command is run from the project root unless noted.

## 0. You need

Git, Node 22, Docker, a GitHub account, an AWS account with the AWS CLI configured (`aws configure`, an admin user just for this one-time bootstrap), and Terraform >= 1.6.

## 1. Install the tooling and make the repo clean (once)

Work in the **new** folder from this zip, not your old copy (the old one has no `lint`/`format` scripts). Windows PowerShell:

```powershell
cd C:\Users\<you>\Downloads
Expand-Archive .\restaurant-qr-app-phase1.zip -DestinationPath .\phase1
cd .\phase1\restaurant-qr-app
Copy-Item <old-folder>\restaurant-qr-app\.env .          # keep your own settings (optional)
```

Then:

```bash
npm install -D eslint @eslint/js globals prettier husky @commitlint/cli @commitlint/config-conventional
npm run format          # one-time reformat so the format check can be strict
npm run lint            # warnings are OK, errors must be fixed
npm test                # includes the new ops tests
```

Tests never read your `.env` (they run with all integrations off), so real Razorpay keys in `.env` are safe. Commit `package.json` and `package-lock.json` together (CI uses `npm ci`, which needs them in sync).

## 2. Create the GitHub repository and push

```bash
git init -b main
npx husky                       # activates the pre-commit / commit-msg hooks
git add -A
git commit -m "chore: initial import with phase 1 pipeline"
git remote add origin git@github.com:YOUR-USER/restaurant-qr-app.git
git push -u origin main
```

Commit messages must look like `feat: add x`, `fix: y`, `chore: z` (Conventional Commits).

## 3. GitHub settings (Settings in the repository)

- Branches > add rule for `main`: require a pull request, require status checks (select: _Lint & format_, _API tests_, _Browser (UI) test_, _Production config gate_, _Secrets & dependencies_, _Docker build, scan & smoke test_), require branches up to date, block force pushes, require linear history.
  Working alone? Set required approvals to 0 (GitHub does not let you approve your own PR).
- Code security: enable Dependabot alerts, Dependabot security updates, Secret scanning and Push protection. CodeQL needs a public repo or GitHub Advanced Security.

## 4. Create the registry and AWS role (Terraform, once)

```bash
cd infra/bootstrap
cp terraform.tfvars.example terraform.tfvars    # set github_repo = "YOUR-USER/restaurant-qr-app"
terraform init
terraform plan
terraform apply
```

If apply says the GitHub OIDC provider already exists, set `create_oidc_provider = false` and re-run.

## 5. Tell GitHub about AWS (no keys involved)

Repository > Settings > Secrets and variables > Actions > **Variables** tab:

| Variable         | Value                       |
| ---------------- | --------------------------- |
| `AWS_ROLE_ARN`   | output `github_ci_role_arn` |
| `AWS_REGION`     | `ap-south-1`                |
| `ECR_REPOSITORY` | `restaurant-qr-app`         |

## 6. Set your real domain

Edit `deploy/prod.env`: `APP_URL=https://order.<your-domain>`. CI validates this file on every PR.

## 7. Prove the pipeline end to end

1. `git switch -c chore/first-pr`, change anything small, commit, push, open a pull request.
2. All six checks must go green. Merge.
3. The **Release image** workflow runs on main: build, Trivy scan, push to ECR, SBOM, signature.
4. Check ECR (console or `aws ecr describe-images --repository-name restaurant-qr-app`) for a tag `sha-<12 chars>`.
5. Verify the signature:

```bash
cosign verify \
  --certificate-identity-regexp "https://github.com/YOUR-USER/restaurant-qr-app/.github/workflows/release.yml@refs/heads/main" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  <account-id>.dkr.ecr.ap-south-1.amazonaws.com/restaurant-qr-app@sha256:<digest>
```

## Phase 1 is done when

- [ ] A PR cannot merge unless all six checks pass
- [ ] Pushing to main produces a scanned, signed, immutable `sha-...` image in ECR
- [ ] `npm run check:prod-env -- --env-file <your real env>` shows no errors
- [ ] No AWS access keys exist anywhere (only the OIDC role)
