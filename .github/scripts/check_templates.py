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
