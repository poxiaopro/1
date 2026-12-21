"""Generate a self-contained workflow for a new repository from the local app sources."""
from pathlib import Path
from textwrap import indent

files = [*sorted(Path("App").glob("*.swift")), Path("App/Orbit.html"), Path("App/agent.js"),
         Path("PocketLab.xcodeproj/project.pbxproj"), Path("legacy/Engine/upstream/NOTICE.md"),
         Path("legacy/Engine/upstream/LICENSE"), Path("legacy/Scripts/device.sh")]
workflow = Path("legacy/build.yml").read_text()
start = workflow.split("      - uses: actions/checkout")[0].replace("contents: read", "contents: none")
start = start.replace("permissions:\n  contents: none", "permissions: {}")
end = workflow[workflow.index("      - name: Build iPhone"):workflow.index("      - name: Check simulator")]
steps = ["mkdir -p App legacy/Engine/upstream PocketLab.xcodeproj legacy/Scripts"]
for f in files:
    content = f.read_text()
    assert '\nPOCKET_END\n' not in content and '${{' not in content and content.endswith('\n')
    parts = ['']
    for line in content.splitlines(keepends=True):
        if len(parts[-1])+len(line)>13000:
            parts.append('')
        parts[-1] += line
    for idx, part in enumerate(parts):
        op = '>' if idx == 0 else '>>'
        steps.append(f"cat {op} '{f}' <<'POCKET_END'\n{part}POCKET_END")
for i, step in enumerate(steps):
    start += f"      - name: Prepare sources {i+1}\n        run: |2\n" + indent(step, ' '*10) + '\n'
Path('dist').mkdir(exist_ok=True)
Path('dist/iphone.yml').write_text(start+end)
