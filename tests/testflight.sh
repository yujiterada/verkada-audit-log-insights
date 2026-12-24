#!/usr/bin/env bash
# Testflight: a full, real deployment of azuredeploy.json into a throwaway resource group, checked end to
# end, then deleted. Run it before using (or sharing) the Deploy to Azure button.
#
#   ./tests/testflight.sh                          # test ./azuredeploy.json in eastus
#   ./tests/testflight.sh -l australiaeast --test-key --verkada-region AU
#   ./tests/testflight.sh --keep                   # leave the test resources for inspection
#
# Options:
#   -l, --location NAME       Collector region (default eastus)
#   --template PATH|URL       Template to test (default ./azuredeploy.json; GitHub main if not found)
#   --packages URL            Where function.zip / dashboard.zip come from (default: latest GitHub release)
#   --verkada-region CODE     US | OHIO | EU | AU | GOV (default US)
#   --test-key                Ask for a real Verkada API key (hidden) so ingestion is tested too.
#                             Without it a placeholder key is used: the code is still proven to run and
#                             reach Verkada, which answers "unauthorized".
#   --free-tier               Use the Cosmos DB free tier (default: no, so your free-tier slot is untouched)
#   --keep                    Don't delete the test resource group at the end
#
# What it costs: a few cents (a short-lived container for the dashboard publish script, serverless Cosmos
# DB, a few minutes of Functions). Time: about 10-20 minutes including clean-up.
# Needs: az (signed in), python3, curl. Exit code 0 only if every check passes.
set -uo pipefail

LOCATION="eastus"; TEMPLATE=""; PACKAGES=""; VREGION="US"; TEST_KEY=0; FREE_TIER=false; KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    -l|--location) LOCATION=$(echo "${2:?}" | tr '[:upper:]' '[:lower:]' | tr -d ' '); shift 2 ;;
    --template) TEMPLATE="${2:?}"; shift 2 ;;
    --packages) PACKAGES="${2:?}"; shift 2 ;;
    --verkada-region) VREGION=$(echo "${2:?}" | tr '[:lower:]' '[:upper:]'); shift 2 ;;
    --test-key) TEST_KEY=1; shift ;;
    --free-tier) FREE_TIER=true; shift ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done

if [ -t 1 ]; then G=$'\033[32m'; R=$'\033[31m'; Y=$'\033[33m'; B=$'\033[1m'; D=$'\033[2m'; X=$'\033[0m'; else G=""; R=""; Y=""; B=""; D=""; X=""; fi
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); printf '  %s✓%s %s\n' "$G" "$X" "$*"; }
fail() { FAIL=$((FAIL + 1)); printf '  %s✗%s %s\n' "$R" "$X" "$*"; }
note() { printf '    %s%s%s\n' "$D" "$*" "$X"; }
section() { printf '\n%s%s%s\n' "$B" "$*" "$X"; }
export PYTHONWARNINGS=ignore::SyntaxWarning

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="yujiterada/verkada-audit-log-insights"
TMP=$(mktemp -d); chmod 700 "$TMP"
RG="rg-verkada-testflight-$(date +%m%d%H%M%S)"
DEPLOYMENT="testflight"
STARTED=$(date +%s)

# ---- clean-up runs however the script ends (finished, failed or Ctrl-C) ---------------------------------
SUFFIX=""
cleanup() {
  rm -rf "$TMP"
  [ "$(az group exists -n "$RG" 2>/dev/null)" = true ] || return 0
  if [ "$KEEP" = 1 ]; then
    printf '\n%sKept%s resource group %s. Delete it later with:\n  az group delete -n %s --yes && az keyvault purge --name kv-verkada-%s\n' "$Y" "$X" "$RG" "$RG" "${SUFFIX:-<suffix>}"
    return 0
  fi
  section "Clean-up"
  echo "  Deleting $RG (5-10 minutes)..."
  if az group delete -n "$RG" --yes -o none 2>/dev/null; then
    echo "  ✓ Resource group deleted"
    if [ -n "$SUFFIX" ] && az keyvault list-deleted --query "[?name=='kv-verkada-$SUFFIX'].name" -o tsv 2>/dev/null | grep -q .; then
      az keyvault purge --name "kv-verkada-$SUFFIX" -o none 2>/dev/null && echo "  ✓ Key Vault kv-verkada-$SUFFIX purged"
    fi
  else
    echo "  ! Couldn't delete $RG. Delete it in the portal."
  fi
}
trap cleanup EXIT
trap 'echo; echo "Interrupted."; exit 130' INT

# ---- 1. Prerequisites -------------------------------------------------------------------------------------
section "1. Prerequisites"
for t in az python3 curl; do command -v "$t" >/dev/null && pass "$t found" || { fail "$t not found"; exit 1; }; done
az account show -o none 2>/dev/null || { fail "Not signed in. Run: az login"; exit 1; }
pass "Subscription: $(az account show --query name -o tsv)"
ME=$(az ad signed-in-user show --query userPrincipalName -o tsv 2>/dev/null || az account show --query user.name -o tsv)

if [ -z "$TEMPLATE" ]; then
  if [ -f "$ROOT/azuredeploy.json" ]; then TEMPLATE="$ROOT/azuredeploy.json"; else TEMPLATE="https://raw.githubusercontent.com/$REPO/main/azuredeploy.json"; fi
fi
if [ -f "$TEMPLATE" ]; then cp "$TEMPLATE" "$TMP/template.json"
else curl -fsSL "$TEMPLATE" -o "$TMP/template.json" || { fail "Couldn't download $TEMPLATE"; exit 1; }; fi
pass "Template: $TEMPLATE"
[ -z "$PACKAGES" ] && PACKAGES=$(python3 -c "import json;print(json.load(open('$TMP/template.json'))['parameters']['packageBaseUrl']['defaultValue'])")
for f in function.zip dashboard.zip; do
  code=$(curl -sIL -o /dev/null -w '%{http_code}' "$PACKAGES/$f")
  [ "$code" = 200 ] && pass "$f is downloadable" || { fail "$f → HTTP $code at $PACKAGES/$f (has the release workflow run?)"; exit 1; }
done
st=$(az provider show -n Microsoft.ContainerInstance --query registrationState -o tsv 2>/dev/null)
[ "$st" = Registered ] && pass "Microsoft.ContainerInstance registered" || { fail "Microsoft.ContainerInstance is $st. Run: az provider register -n Microsoft.ContainerInstance --wait"; exit 1; }

API_KEY="testflight-placeholder-key-not-real"
if [ "$TEST_KEY" = 1 ]; then printf '    Verkada API key (hidden), then Enter: '; IFS= read -rs API_KEY; echo; fi

# ---- 2. Deploy ---------------------------------------------------------------------------------------------
section "2. Deploy to throwaway resource group $RG ($LOCATION)"
az group create -n "$RG" -l "$LOCATION" --tags purpose=testflight -o none || { fail "Couldn't create $RG"; exit 1; }
SUFFIX="tf$(python3 -c 'import secrets;print(secrets.token_hex(2))')"
python3 - "$TMP/params.json" "$LOCATION" "$VREGION" "$API_KEY" "$FREE_TIER" "$ME" "$SUFFIX" "$PACKAGES" <<'PY'
import json, sys
f, loc, region, key, free, me, suffix, pkg = sys.argv[1:]
p = {"deployCollector": True, "deployVisualization": True, "location": loc, "nameSuffix": suffix,
     "verkadaRegion": region, "verkadaApiKey": key, "retentionDays": 30, "cosmosFreeTier": free == "true",
     "dashboardAdminEmail": me, "existingCosmosAccountId": "", "packageBaseUrl": pkg}
json.dump({"$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#",
           "contentVersion": "1.0.0.0", "parameters": {k: {"value": v} for k, v in p.items()}}, open(f, "w"))
PY
chmod 600 "$TMP/params.json"; API_KEY=""
note "Name suffix $SUFFIX · retention 30 days · free tier $FREE_TIER · admin $ME"

az deployment group create -g "$RG" -n "$DEPLOYMENT" --template-file "$TMP/template.json" \
  --parameters @"$TMP/params.json" --no-wait -o none 2>"$TMP/create.err" || { fail "Azure rejected the deployment:"; sed 's/^/      /' "$TMP/create.err"; exit 1; }

while :; do
  state=$(az deployment group show -g "$RG" -n "$DEPLOYMENT" --query properties.provisioningState -o tsv 2>/dev/null || echo Starting)
  done_n=$(az deployment operation group list -g "$RG" -n "$DEPLOYMENT" --query "length([?properties.provisioningState=='Succeeded'])" -o tsv 2>/dev/null || echo 0)
  printf '\r    %s · %s resources done · %ss   ' "$state" "${done_n:-0}" "$(( $(date +%s) - STARTED ))"
  case "$state" in Succeeded|Failed|Canceled) echo; break ;; esac
  [ $(( $(date +%s) - STARTED )) -gt 2700 ] && { echo; fail "Deployment still running after 45 minutes"; exit 1; }
  sleep 15
done

if [ "$state" != Succeeded ]; then
  fail "Deployment $state. Failed steps:"
  az deployment operation group list -g "$RG" -n "$DEPLOYMENT" -o json 2>/dev/null > "$TMP/ops.json"
  python3 - "$TMP/ops.json" <<'PY'
import json, sys
def flat(e, depth=0):
    out = []
    if e.get("code") or e.get("message"):
        out.append("  " * depth + "%s: %s" % (e.get("code", ""), e.get("message", "")))
    for d in e.get("details") or []:
        out += flat(d, depth + 1)
    return out
for op in json.load(open(sys.argv[1])):
    p = op["properties"]
    if p.get("provisioningState") != "Failed":
        continue
    t = p.get("targetResource") or {}
    sm = p.get("statusMessage") or {}
    err = sm.get("error") if isinstance(sm, dict) and sm.get("error") is not None else (sm if isinstance(sm, dict) else {"message": str(sm)})
    print("      %s %s" % (t.get("resourceType"), t.get("resourceName")))
    for line in flat(err) or ["(no error text from Azure)"]:
        print("        " + line)
PY
  SCRIPT=$(az resource list -g "$RG" --resource-type Microsoft.Resources/deploymentScripts --query "[0].name" -o tsv 2>/dev/null)
  if [ -n "$SCRIPT" ]; then
    note "Dashboard publish script log (last 40 lines):"
    az deployment-scripts show-log -g "$RG" -n "$SCRIPT" --query log -o tsv 2>/dev/null | tail -40 | sed 's/^/      /'
  fi
  exit 1
fi
pass "Deployment succeeded in $(( $(date +%s) - STARTED ))s"

out() { az deployment group show -g "$RG" -n "$DEPLOYMENT" --query "properties.outputs.$1.value" -o tsv 2>/dev/null; }
FUNC=$(out functionAppName); COSMOS=$(out cosmosAccountName); DASH_URL=$(out dashboardUrl); INVITE=$(out dashboardInvitation)
[ "$(out nameSuffix)" = "$SUFFIX" ] && pass "Outputs: nameSuffix $SUFFIX, $FUNC, $COSMOS" || fail "Outputs missing or nameSuffix wrong ($(out nameSuffix))"

# ---- 3. Collector ------------------------------------------------------------------------------------------
section "3. Collector"
ref=$(az rest --method get --url "https://management.azure.com/subscriptions/$(az account show --query id -o tsv)/resourceGroups/$RG/providers/Microsoft.Web/sites/$FUNC/config/configreferences/appsettings/VERKADA_API_KEY?api-version=2023-12-01" --query properties.status -o tsv 2>/dev/null)
[ "$ref" = Resolved ] && pass "Function reads the API key from Key Vault (reference Resolved)" || fail "Key Vault reference status: ${ref:-unknown}"

url=$(az functionapp config appsettings list -g "$RG" -n "$FUNC" --query "[?name=='VERKADA_BASE_URL'].value" -o tsv 2>/dev/null)
want=$(python3 -c "import json;print(json.load(open('$TMP/template.json'))['variables']['verkadaUrls']['$VREGION'])")
[ "$url" = "$want" ] && pass "Verkada API address $url" || fail "VERKADA_BASE_URL is '$url', expected '$want'"

ttl=$(az cosmosdb sql container show -g "$RG" -a "$COSMOS" -d verkada -n audit_logs --query resource.defaultTtl -o tsv 2>/dev/null)
[ "$ttl" = $((30 * 86400)) ] && pass "Cosmos DB retention set (30 days = ${ttl}s)" || fail "Cosmos DB defaultTtl is '${ttl:-none}', expected $((30 * 86400))"

FUNCS=""
for _ in $(seq 1 20); do
  FUNCS=$(az functionapp function list -g "$RG" -n "$FUNC" --query "[].name" -o tsv 2>/dev/null | sed 's#.*/##' | sort | tr '\n' ' ')
  case "$FUNCS" in *backfill*ingest_audit_logs*) break ;; esac
  sleep 15
done
case "$FUNCS" in *backfill*ingest_audit_logs*) pass "Function code installed and running: $FUNCS" ;;
  *) fail "Functions not found after 5 minutes (found: ${FUNCS:-none}). Code package didn't start." ;; esac

HOST=$(az functionapp show -g "$RG" -n "$FUNC" --query "properties.defaultHostName" -o tsv 2>/dev/null)
[ -z "$HOST" ] && HOST=$(az functionapp show -g "$RG" -n "$FUNC" --query "hostNames[0]" -o tsv 2>/dev/null)
KEY=$(az functionapp keys list -g "$RG" -n "$FUNC" --query functionKeys.default -o tsv 2>/dev/null)
if [ -n "$HOST" ] && [ -n "$KEY" ]; then
  printf 'x-functions-key: %s\n' "$KEY" > "$TMP/fk.h"; KEY=""
  code=$(curl -s -m 240 -o "$TMP/bf.json" -w '%{http_code}' -X POST "https://$HOST/api/backfill?days=1" -H @"$TMP/fk.h")
  body=$(head -c 300 "$TMP/bf.json")
  if [ "$TEST_KEY" = 1 ]; then
    [ "$code" = 200 ] && pass "Backfill with your key stored events: $body" || fail "Backfill → HTTP $code: $body"
  else
    case "$code:$body" in
      502:*error*) pass "Backfill runs and reaches Verkada (placeholder key refused, as expected)"; note "$body" ;;
      *) fail "Backfill → HTTP $code: $body" ;;
    esac
  fi
else
  fail "Couldn't get the Function's address or key"
fi

# ---- 4. Dashboard ------------------------------------------------------------------------------------------
section "4. Dashboard"
[ -n "$DASH_URL" ] && pass "Dashboard URL $DASH_URL" || fail "No dashboardUrl output"
if [ -n "$DASH_URL" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' "$DASH_URL/denied.html")
  [ "$code" = 200 ] && pass "Dashboard files published" || fail "denied.html → HTTP $code (dashboard not published)"
  page=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "$DASH_URL/")
  case "$page" in 302*/.auth/login*) pass "Locked: signed-out visitors go to sign-in" ;; *) fail "Signed-out visitor got: $page" ;; esac
  api=$(curl -s -o /dev/null -w '%{http_code}' "$DASH_URL/api/events")
  [ "$api" != 200 ] && pass "API refuses signed-out requests (HTTP $api)" || fail "API answered a signed-out request"
fi
case "$INVITE" in https://*) pass "Invitation created for $ME" ;; *) fail "No invitation link in outputs (${INVITE:-empty})" ;; esac

# ---- Result ------------------------------------------------------------------------------------------------
printf '\n%sTestflight:%s %s%d passed%s, %s%d failed%s in %ss\n' "$B" "$X" "$G" "$PASS" "$X" "$R" "$FAIL" "$X" "$(( $(date +%s) - STARTED ))"
[ "$FAIL" -eq 0 ] && echo "The template deploys and works end to end." || echo "Fix the ✗ items; the errors above are Azure's own messages."
[ "$FAIL" -eq 0 ]
