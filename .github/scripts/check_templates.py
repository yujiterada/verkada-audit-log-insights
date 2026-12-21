"""Checks azuredeploy.json and createUiDefinition.json before a release.

- Both files are valid JSON.
- Every value the wizard outputs is a template parameter, and every template parameter without a
  default is set by the wizard.
- Template expressions have balanced brackets and only name parameters and variables that exist.
- reference()/listKeys() in conditional resources are guarded with if(), because ARM evaluates them
  even when the resource isn't deployed.
"""
import json
import re
import sys

errors = []
template = json.load(open("azuredeploy.json"))
ui = json.load(open("createUiDefinition.json"))

params = template["parameters"]
outputs = ui["parameters"]["outputs"]
for name in outputs:
    if name not in params:
        errors.append(f"wizard outputs '{name}', which the template doesn't have")
for name, spec in params.items():
    if "defaultValue" not in spec and name not in outputs:
        errors.append(f"template parameter '{name}' has no default and the wizard doesn't set it")

# Built-in role IDs, from Microsoft's list (learn.microsoft.com/azure/role-based-access-control/built-in-roles).
# A wrong ID makes the deployment fail with RoleDefinitionDoesNotExist. Run scripts/preflight.sh to check
# them against a real subscription.
BUILT_IN_ROLES = {
    "contributor": "b24988ac-6180-42a0-ab88-20f7382dd24c",                 # Contributor
    "storageBlobDataOwner": "b7e6dc6d-f1e8-4753-8033-0f276bb0955b",        # Storage Blob Data Owner
    "storageQueueDataContributor": "974c5e8b-45b9-4653-ba55-5f855dd0fb88", # Storage Queue Data Contributor
    "storageTableDataContributor": "0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3", # Storage Table Data Contributor
    "keyVaultSecretsUser": "4633458b-17de-408a-b874-0445c86b69e6",         # Key Vault Secrets User
}
for key, rid in template["variables"].get("roles", {}).items():
    if key not in BUILT_IN_ROLES:
        errors.append(f"role '{key}' isn't in the checked list; add its ID from Microsoft's built-in roles page")
    elif rid.lower() != BUILT_IN_ROLES[key]:
        errors.append(f"role '{key}' is {rid}, but Microsoft's ID is {BUILT_IN_ROLES[key]}")

names_p, names_v = set(params), set(template["variables"])


def walk(x, path, check_guard=None):
    if isinstance(x, dict):
        for k, v in x.items():
            walk(v, f"{path}.{k}", check_guard)
    elif isinstance(x, list):
        for i, v in enumerate(x):
            walk(v, f"{path}[{i}]", check_guard)
    elif isinstance(x, str) and x.startswith("[") and x.endswith("]") and not x.startswith("[["):
        expr = x[1:-1]
        bare = re.sub(r"'(?:[^']|'')*'", "''", expr)
        if bare.count("(") != bare.count(")") or bare.count("[") != bare.count("]"):
            errors.append(f"unbalanced expression at {path}")
        for n in re.findall(r"parameters\('([^']+)'\)", expr):
            if n not in names_p:
                errors.append(f"unknown parameter '{n}' at {path}")
        for n in re.findall(r"variables\('([^']+)'\)", expr):
            if n not in names_v:
                errors.append(f"unknown variable '{n}' at {path}")
        if check_guard and ("reference(" in expr or "listKeys(" in expr) and not expr.startswith("if("):
            errors.append(f"unguarded reference/listKeys in a conditional resource at {path}")


walk(template["variables"], "variables")
for i, r in enumerate(template["resources"]):
    body = {k: v for k, v in r.items() if k not in ("dependsOn",)}
    walk(body, f"resources[{i}]({r['type']})", check_guard="condition" in r)
for name, o in template["outputs"].items():
    walk(o, f"outputs.{name}", check_guard="condition" in o)

if errors:
    print("\n".join(errors))
    sys.exit(1)
print(f"OK: {len(template['resources'])} resources, {len(params)} parameters, wizard sets {len(outputs)}")
