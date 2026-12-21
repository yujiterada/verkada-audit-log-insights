# Verkada Audit Log Visualizer — Summary & PRD

Repository: `github.com/yujiterada/verkada-audit-log-insights` (public). Owner: yuji.terada@lvl-37.com.
Last updated: 20 Dec 2026.

---

## 1. Summary

**What it is.** A Deploy to Azure solution that collects Verkada audit logs every 15 minutes into the
customer's own Azure subscription and shows them on an invite-only dashboard built for usage review
and misuse detection ("who is watching what, when, and from where").

**How it's delivered.** A **Deploy to Azure** button in the README opens a portal wizard. The wizard
deploys everything into one resource group from `azuredeploy.json` (ARM) and installs the code from
the latest GitHub release. Pushing to `main` tests, builds and publishes a new release.

```
 GitHub (public repo)
   push to main ──► Actions: test ─► build function.zip + dashboard.zip ─► latest release
                                                                              │
 Deploy to Azure button ─► portal wizard (createUiDefinition.json)            │ downloaded by
   └─► azuredeploy.json ─► resource group ────────────────────────────────────┘
         Collector:     Key Vault ─► Function App (Flex) ─► Cosmos DB
                        (OneDeploy installs function.zip)
         Visualization: Static Web App ◄─ deployment script publishes dashboard.zip, invites admin
```

**Runtime data flow.**

```
Verkada API (region URL) ─► Function (timer 15 min, Python 3.11) ─► Cosmos DB (one doc per event, TTL)
                                                                         │ read-only key
                                                     Static Web App /api/events ─► dashboard (invited users)
```

**Key decisions.**

| Decision | Why |
| --- | --- |
| Deploy to Azure button + wizard | One click for any Azure user; no local tools. |
| Public GitHub repo | The button must fetch the template and packages from a public link; the code holds no secrets. |
| ARM JSON (not Bicep) as source | The button needs ARM JSON; one source avoids drift. |
| Flex Consumption + OneDeploy | Current serverless plan (Linux Consumption retires after Sept 2028); OneDeploy installs the code from the release during deployment. |
| Deployment script for the dashboard | Static Web Apps have no "run from package" setting; a short-lived container publishes it and creates the admin's invitation. |
| No auto-update of running deployments | Simpler and safer; re-running the button updates in place. |
| Key Vault for the Verkada key | Never in code, logs or app settings. |
| Cosmos DB free tier optional | Free 1000 RU/s + 25 GB, but only one per subscription. |
| Retention as Cosmos DB TTL | Deletes old events automatically; 30 days to 7 years or forever. |
| Static Web App Free + invitations | Invite-only at no cost; Standard plan is the path to tenant-only sign-in. |
| Read-only Cosmos key for the dashboard | The dashboard can never change or delete data. |

---

## 2. Goals and non-goals

**Goals**
- G1. Anyone with an Azure subscription and a Verkada API key can deploy it from a button.
- G2. Collect every Verkada audit event within ~15 minutes, in the customer's own subscription.
- G3. Retention set by the customer (30 days to 7 years, or forever).
- G4. Show usage at a glance and drill into who did what, when, where.
- G5. Surface patterns worth a second look (after-hours, old footage, exports, setting changes, many IPs).
- G6. Mostly free-tier resources.

**Non-goals**
- Alerting or notifications.
- Changing anything in Verkada.
- Automatic updates of running deployments.
- Tenant-only sign-in (needs the Standard plan).

---

## 3. Requirements

### Deployment (wizard)
| ID | Requirement | Status |
| --- | --- | --- |
| W1 | Deploy to Azure button in the README with a custom wizard (`createUiDefinition.json`). | Built |
| W2 | Basics: subscription, resource group, and "What do you want to deploy?": Collector and/or Visualization (at least one). | Built |
| W3 | Collector: Azure region (live list of regions offering Flex Consumption), Verkada org region, API key (hidden), retention, Cosmos free tier (Yes default, with note). | Built |
| W4 | Visualization: dashboard admin email; existing Cosmos DB account when deployed without the Collector. | Built |
| W5 | Verkada region sets the API URL: US `api.verkada.com`, OHIO `api.oh.verkada.com`, EU `api.eu.verkada.com`, AU `api.au.verkada.com`, GOV `api.verkadagov.com`. | Built |
| W6 | Outputs: dashboard URL and the admin's invitation link. | Built |
| W7 | Each new deployment gets a random 6-character name suffix, so it never clashes with recently deleted resources (Cosmos DB deletion, Key Vault soft delete). Re-running with the same resource group and the existing suffix updates in place and keeps the data. | Built |

### Ingestion
| ID | Requirement | Status |
| --- | --- | --- |
| R1 | `POST /token` with `x-api-key`, then `GET /v2/core/audit_logs` with `x-verkada-auth`, at the region URL. | Done |
| R2 | Every 15 minutes, 15-minute window plus 5 minutes of overlap (a 20-minute range per run). | Done |
| R3 | Follow `cursor` paging; read `items`; `limit` 200. | Done |
| R4 | One Cosmos DB document per event: `id` = SHA-256 of the event, `pk` = event name, `ingestedAt`. | Done |
| R5 | Flat top-level copies of nested fields (duration, footage start, device name/site/type/detail). | Done |
| R6 | Keep all event types. | Done |
| R7 | Retry 429 and 5xx; refresh the token once on 401. | Done |
| R8 | `POST /api/backfill?days=N` (1–31); returns the error text on failure. | Done |
| R9 | Retention via container TTL from the wizard. | Built |

### Security
| ID | Requirement | Status |
| --- | --- | --- |
| S1 | Verkada key only in Key Vault (RBAC); Function reads it by Key Vault reference. | Done |
| S2 | Function reaches Storage and Cosmos DB with managed identity. | Done |
| S3 | Dashboard: every page and `/api/*` require the `reviewer` role; the API checks again. | Done |
| S4 | Dashboard reads Cosmos DB with the read-only key, server-side only. | Done |
| S5 | Strict security headers (CSP without inline scripts, no framing, no referrer). | Done |
| S6 | Dashboard publisher identity has Contributor on the resource group only (resource-level assignment on a Static Web App failed with RoleDefinitionDoesNotExist). | Built |

### Dashboard
| ID | Requirement | Status |
| --- | --- | --- |
| D1 | Title "Verkada Audit Log Visualizer"; signed-in user and Sign out. | Done |
| D2 | Datadog-style timeline: presets 15m–1 month, calendar, back/forward, zoom out, refresh; ~90–150 bars at "nice" intervals; hover; drag or click to zoom (min 1 minute). | Done |
| D3 | "unknown" for missing values; users as "name (email)". | Done |
| D4 | Boxes with bar lists, search per box, click to filter, chips to undo; filters in the URL. | Done |
| D5 | Short titles with descriptions behind an ⓘ icon. | Done |
| D6 | Aligned bars and rows; light/dark; phone layout. | Done |
| D7 | Up to 20,000 events per load, newest first; warns when capped; refresh every 15 minutes. | Done |

**Boxes:** Busiest sites · Event types · Most active users · Most watched sites · Most watched cameras ·
Top viewers · Settings changes · Oldest footage viewed · Users on multiple IPs · Top IP addresses ·
Views by hour · Review signals (table).

Review score = 2 × after-hours views + long live views + 2 × old-footage views + 3 × exports + people
lookups. Business hours and time zone: set per viewer under ⚙ Settings (default: browser time zone, 07:00–19:00, weekends after hours).

### Release pipeline
| ID | Requirement | Status |
| --- | --- | --- |
| P1 | On push to `main`: pytest, dashboard API tests, template/wizard consistency check, ARM-TTK (advice). | Built |
| P2 | Build `function.zip` (with Linux Python packages) and `dashboard.zip`. | Built |
| P3 | Publish as the latest GitHub release; keep 10. | Built |
| P4 | Pull requests run tests only. | Built |

---

## 4. Deployed resources (per resource group)

| Part | Resource | Name |
| --- | --- | --- |
| Collector | Key Vault | `kv-verkada-<suffix>` (secret `verkada-api-key`) |
| Collector | Function App + Flex plan | `verkada-func-<suffix>`, `verkada-plan-<suffix>` |
| Collector | Storage | `verkadast<suffix>` (host + code package) |
| Collector | Cosmos DB | `verkada-cosmos-<suffix>`, db `verkada`, container `audit_logs`, pk `/pk` |
| Collector | Log Analytics + App Insights | `verkada-logs-<suffix>`, `verkada-ai-<suffix>` (30-day logs) |
| Visualization | Static Web App (Free) | `verkada-dash-<suffix>`, region = nearest offering Static Web Apps |
| Visualization | Managed identity + deployment script | `verkada-publisher-<suffix>`, `verkada-publish-dashboard-<suffix>` (container removed after success) |

`<suffix>` is random per new deployment (shown in Outputs as `nameSuffix`); enter it in the wizard to update that deployment.

---

## 5. Open issues and risks

| ID | Item | Next step |
| --- | --- | --- |
| O1 | Not yet deployed for real: template, wizard, OneDeploy and the deployment script are checked offline only. | First run after pushing; fix anything the portal reports. |
| O2 | OneDeploy on Flex has reported failures (404s, role propagation). | Re-run the button; fallback is a post-deploy code upload. |
| O3 | Deployment script needs container instances and a temporary storage account; strict Azure policies can block it. | Document the policy exception if a customer hits it. |
| O4 | "Settings changes" matches event-name keywords; not checked against real change events. | Collect real event names and adjust. |
| O5 | Free plan: any Microsoft account can reach sign-in; access by invitation (max 25, links valid 7 days). | Standard plan + custom Entra provider for tenant-only sign-in. |
| O6 | Dashboard loads max 20,000 events per range. | Server-side aggregation if volumes grow. |
| O7 | Key Vault soft delete blocks redeploying to a same-named resource group for 7 days unless purged. | Documented in README. |
| O8 | No initial history load; backfill is manual (Function URL + curl). | Optional wizard field for initial backfill days. |
| O9 | The previous backfill HTTP 500 is now reported with its error text, but the cause isn't confirmed. | Check after the first real deployment. |
