## What and why

<!-- One or two sentences. Link the issue. -->

## How was it tested

- [ ] `npm test` passes locally
- [ ] Manually tried the change (guest page / admin page / payment flow where relevant)

## Checklist

- [ ] No secrets, keys or real customer data in the diff
- [ ] Schema change? Migration added and tested on a copy of real data
- [ ] New env var? Added to `.env.example` and `scripts/check-prod-env.js` if it matters in production
- [ ] User-visible or operational change? README / runbook updated
- [ ] Commit messages follow Conventional Commits (`feat:`, `fix:`, `chore:` ...)
