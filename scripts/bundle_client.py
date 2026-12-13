"""Generate the HACS release's private copy of the independently packaged client."""

import argparse
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MODULES = (
    "__init__.py",
    "async_client.py",
    "automation.py",
    "cloud_protocol.py",
    "cloud_backend.py",
    "cloud_edits.py",
    "database.py",
    "models.py",
    "recipe_import.py",
    "shopping.py",
    "shopping_plan.py",
    "sync_snapshot.py",
)
DESTINATION = ROOT / "custom_components/recipe_keeper/_vendor/recipe_keeper_client"


CATALOG_DIR = "store_catalogs"


def client_files() -> tuple[str, ...]:
    source = ROOT / "src/recipe_assistant"
    return (
        *MODULES,
        *(
            path.relative_to(source).as_posix()
            for path in sorted((source / CATALOG_DIR).glob("*.json"))
        ),
    )


def bundle(check: bool = False) -> None:
    license_data = (ROOT / "LICENSE").read_bytes()
    license_target = DESTINATION.parent.parent / "LICENSE"
    if check:
        if not license_target.exists() or license_target.read_bytes() != license_data:
            raise SystemExit("Bundled license differs; run scripts/bundle_client.py")
    else:
        license_target.parent.mkdir(parents=True, exist_ok=True)
        license_target.write_bytes(license_data)
    hashes = {}
    names = client_files()
    for target in (DESTINATION / CATALOG_DIR).glob("*.json"):
        if f"{CATALOG_DIR}/{target.name}" not in names:
            if check:
                raise SystemExit(f"Obsolete bundled catalog: {target.name}")
            target.unlink()
    for name in names:
        source = (ROOT / "src/recipe_assistant" / name).read_bytes()
        destination = DESTINATION / name
        hashes[name] = hashlib.sha256(source).hexdigest()
        if check:
            if not destination.exists() or destination.read_bytes() != source:
                raise SystemExit(
                    f"Bundled client differs: {name}; run scripts/bundle_client.py"
                )
        else:
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(source)
    manifest = (
        json.dumps(
            {
                "version": "0.4.11",
                "sha256": hashes,
                "license_sha256": hashlib.sha256(license_data).hexdigest(),
            },
            indent=2,
        )
        + "\n"
    ).encode()
    target = DESTINATION.parent / "manifest.json"
    if check:
        if not target.exists() or target.read_bytes() != manifest:
            raise SystemExit("Bundled client manifest differs")
    else:
        target.write_bytes(manifest)
        (DESTINATION.parent / "__init__.py").write_text(
            '"""Generated client bundle; edit canonical source, then regenerate."""\n'
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    bundle(parser.parse_args().check)
