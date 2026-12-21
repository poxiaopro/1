from pathlib import Path
import subprocess
import tempfile
import yaml

spec = yaml.safe_load(Path("dist/iphone.yml").read_text())
steps = spec["jobs"]["iphone"]["steps"]
with tempfile.TemporaryDirectory() as d:
    for step in steps:
        if step.get("name","").startswith("Prepare sources"):
            subprocess.run(["bash", "-ec",step["run"]],cwd=d,check=True)
    files=list(Path(d).rglob('*'))
    for f in files:
        if f.is_file():
            assert f.read_bytes() == Path(f.relative_to(d)).read_bytes(), f
    for path in ["App/agent.js","App/Orbit.html","App/PageView.swift","App/Workspace.swift",
                 "App/PocketLab.swift","PocketLab.xcodeproj/project.pbxproj","legacy/Engine/upstream/LICENSE",
                 "legacy/Engine/upstream/NOTICE.md","legacy/Scripts/device.sh"]:
        assert (Path(d) / path).is_file()
    print("Embedded iOS project reproduced byte for byte")
