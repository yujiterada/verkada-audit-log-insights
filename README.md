# Verkada Audit Log Insights

> Community project. Not affiliated with, endorsed by or supported by Verkada Inc. "Verkada" is a
> trademark of Verkada Inc., used here only to describe what this tool works with.

Collects your Verkada audit logs every 15 minutes into your own Azure subscription and shows them on
an invite-only dashboard: who watched which cameras, when, from where, and what changed.

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fyujiterada%2Fverkada-audit-log-insights%2Fmain%2Fazuredeploy.json/createUIDefinitionUri/https%3A%2F%2Fraw.githubusercontent.com%2Fyujiterada%2Fverkada-audit-log-insights%2Fmain%2FcreateUiDefinition.json)

The button opens a wizard in the Azure portal and deploys everything into one resource group.

## What gets deployed

You choose one or both parts on the first page of the wizard.

| Part | Resources | What it does |
| --- | --- | --- |
| **Verkada Audit Log Collector** | Key Vault, Function App (Flex Consumption, Python 3.11), Cosmos DB for NoSQL, Storage, Application Insights, Log Analytics | Reads `/v2/core/audit_logs` from your Verkada region every 15 minutes and stores each event as its own document. The API key lives only in Key Vault. |
| **Verkada Audit Log Visualization** | Static Web App (Free plan) with a small read-only API | The dashboard: timeline with time picker, busiest sites, event types, watch time, settings changes, oldest footage viewed, users on multiple IPs, review signals. Only invited people can open it. |

## Before you start

- **Azure:** permission to create resources **and grant roles** in the subscription: **Owner**, or
  **Contributor + User Access Administrator**. The template gives the Function access to Key Vault,
  Storage and Cosmos DB, and gives the dashboard publisher identity (`verkada-publisher-…`)
  Contributor on the resource group so it can publish the dashboard and invite the admin.
- **Verkada:** an API key with **Core read-only** permission (Verkada Command → Admin → Verkada API →
  + New API Key). It only works in the region your organization was created in.

## The wizard

| Page | Field | Notes |
| --- | --- | --- |
| Basics | Subscription, resource group | Use a new resource group; deleting it later removes everything. |
| Basics | What do you want to deploy? | Collector, Visualization, or both (at least one). |
| Basics | Existing suffix (only to update) | Leave empty for a new deployment: it gets a new random suffix, so names never clash with recently deleted resources. To update a deployment, enter its suffix. |
| Collector | Azure region | Lists only regions that currently offer Azure Functions Flex Consumption. |
| Collector | Verkada organization region | Sets the API address: US `api.verkada.com`, Ohio `api.oh.verkada.com`, EU `api.eu.verkada.com`, Australia `api.au.verkada.com`, GovCloud `api.verkadagov.com`. |
| Collector | Verkada API key | Hidden as you type; stored only in Key Vault. When updating, leave it blank to keep the current key. |
| Collector | Keep audit logs for | 30 days to 7 years, or forever. Older events are deleted automatically. |
| Collector | Use Cosmos DB free tier? | Yes = first 1000 RU/s and 25 GB free. Only one per subscription: choose **No** if the subscription already has one (No = serverless, pay per use). |
| Visualization | Dashboard admin email | Invited automatically; the invitation link is in the deployment outputs. |
| Visualization | Cosmos DB account | Only when deploying the dashboard without the collector: pick the account an earlier collector deployment created. |

## After it finishes

1. Open the deployment's **Outputs** (Deployments → the latest one → Outputs).
2. Open **dashboardInvitation** while signed in to Microsoft as the admin email, and accept. The link
   is valid for 7 days.
3. Open **dashboardUrl**. New audit events arrive every 15 minutes.

**Load history (optional).** The collector starts from the time it's deployed. To load up to 31
earlier days: portal → Function App `verkada-func-…` → Functions → **backfill** → **Get function URL**
(default key), then run:

```bash
curl -X POST "<function URL>&days=31"
```

It answers with how many events it stored, or with the error if Verkada or Cosmos DB refused.

**Invite more people.** Portal → Static Web App `verkada-dash-…` → Role management → **Invite**:
provider *Microsoft Entra ID*, their email, role `reviewer`, expiry up to 168 hours. Send them the
link. The free plan allows 25 invited users. Remove someone in the same place.

**Change the API key or settings.** Run the button again with the same resource group, enter the
deployment's suffix under "Existing suffix (only to update)", and change what you need: the wizard shows
the current settings, and a blank API key keeps the current one. Everything is updated
in place and the data is kept. The suffix is in the deployment's Outputs as `nameSuffix`, and at the
end of every resource name (`verkada-func-<suffix>`). (Or update secret `verkada-api-key` in
the Key Vault; this needs the *Key Vault Secrets Officer* role.)

**Update to the latest version.** Run the button again with the same resource group and the existing
suffix. It installs the newest release.

## Delete everything

1. Portal → Resource groups → your group → **Delete resource group**.
2. Optional: portal → Key vaults → **Manage deleted vaults** → select `kv-verkada-…` → **Purge**. Key
   Vault keeps deleted vaults for 7 days. A new deployment uses a new suffix, so a leftover vault
   doesn't block it; purging just tidies up.

Deleting the Cosmos DB account frees the subscription's free-tier slot (this can take a few minutes).

## How releases work

Every push to `main` runs `.github/workflows/release.yml`:

1. Tests: the collector (pytest), the dashboard API (`node --test`), and a check that
   `azuredeploy.json` and `createUiDefinition.json` agree.
2. Builds `function.zip` (code plus Linux Python packages) and `dashboard.zip` (page and API).
3. Publishes them as the **latest GitHub release**, keeping the 10 newest.

The button always uses the template on `main` and the packages from the latest release. Pushing to
`main` doesn't change running deployments; they update when the button is run again.

After the very first push, wait for the workflow to finish before using the button: it needs a
release to download from.

## Repository layout

```
azuredeploy.json            ARM template: everything the button deploys
createUiDefinition.json     the wizard
src/                        collector Function (Python): timer every 15 min + POST /api/backfill
dashboard/app/              dashboard page, styles, d3, staticwebapp.config.json (invite-only lock)
dashboard/api/events/       GET /api/events: role check + read-only Cosmos DB query
tests/                      collector unit tests (pytest) and dashboard API tests (node --test)
.github/workflows/          build and release
.github/scripts/            template checks
docs/SUMMARY_AND_PRD.md     summary and product requirements
```

## Development

```bash
pip install -r src/requirements.txt -r requirements-dev.txt && pytest -q
node --test tests/api_events.test.js
python3 .github/scripts/check_templates.py
```

To try a wizard change before merging, paste `createUiDefinition.json` into the
[Create UI Definition sandbox](https://portal.azure.com/#view/Microsoft_Azure_CreateUIDef/SandboxBlade).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Deployment fails on the Cosmos DB account mentioning free tier | The subscription already has a free-tier account: run again with free tier **No**. |
| Deployment fails with Conflict, or "already exists in deleted state" | You entered the suffix of a deployment whose resources were deleted. Leave the suffix empty for a fresh deployment, or purge the deleted vault / wait for the Cosmos DB deletion to finish. |
| Deployment fails on `onedeploy` | The code package couldn't be downloaded: check the repo has a release (Releases, right side of the repo page) with `function.zip`. If it does, the Function's storage access wasn't active yet: run the button again with the same values. |
| Deployment fails on `verkada-publish-dashboard-…` | Open that resource → Logs for the reason; run the button again. |
| Dashboard says "You don't have access yet" | Accept your invitation, or invite yourself under Role management. |
| No data after 15 minutes | Function App → Functions → `ingest_audit_logs` → Invocations. A 401 from Verkada means the key or the Verkada region is wrong. |
