# Inbound alert fixtures

Sanitized payloads for the three inbound webhook formats OpenUptime accepts: generic JSON, Prometheus Alertmanager v4 and Grafana Alerting. Each format has a firing and a recovery sample with the same stable identity and timestamps, so you can replay a transition and verify recovery.

See the [inbound alert sources guide](https://openuptime.app/docs/inbound-alerts) for setup, or `apps/web/src/pages/docs/inbound-alerts.astro` in this repository. Replace `https://openuptime.example.com` and `<token>` in the examples with your deployment and the credential shown once when you create an integration.

- `generic-firing.json` / `generic-recovery.json` → `POST /api/inbound/webhook/generic/<token>`
- `alertmanager-firing.json` / `alertmanager-recovery.json` → `POST /api/inbound/webhook/alertmanager/<token>`
- `grafana-firing.json` / `grafana-recovery.json` → `POST /api/inbound/webhook/grafana/<token>`

All addresses, fingerprints and annotations are made up for documentation.
