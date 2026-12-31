import { describe, expect, it } from "vitest";
import { editsFileDirectly } from "../../scripts/behavior/direct-edits.js";

const bash = (command: string) =>
  editsFileDirectly({ name: "Bash", input: { command } }, ["lease.md"]);

describe("editsFileDirectly", () => {
  it.each([
    "cat lease.md",
    "grep -n deposit lease.md > /dev/null && echo found",
    "grep -n deposit lease.md 2>/dev/null",
    "sed -n 1,5p lease.md",
    "awk 'length > 80' lease.md",
    "cp lease.md /tmp/copy.md",
    "echo hi > /tmp/other.txt",
    "grep -c the lease.md | tee /tmp/count.txt",
    "sed -i 's/a/b/' /tmp/other.txt && cat lease.md",
    "python3 -c \"import sys; sys.stdout.write(open('lease.md').read())\"",
    "python3 -c \"open('/tmp/x', 'w').write(open('lease.md').read())\"",
    "python3 -c \"d=open('lease.md').read(); open('/tmp/x','w').write(d.upper())\"",
    "python3 - <<'X'\nd = open('lease.md').read()\nout = '/tmp/x'\nopen(out, 'w').write(d)\nX",
    "cat lease.md > /tmp/lease.md.orig",
    "cp lease.md new-lease.md",
    "sed -i 's/14/30/' old-lease.md; cat lease.md",
    "python3 -c \"from pathlib import Path; d=open('lease.md').read(); out='/tmp/x'; Path(out).write_text(d)\"",
    "python3 - <<'X'\nimport os, tempfile\ntmp = tempfile.mkdtemp()\nfor n in ['lease.md']:\n  d = open(n).read()\n  open(os.path.join(tmp, n), 'w').write(d)\nX",
    'F=lease.md; O=/tmp/copy.md; cat "$F" > "$O"',
    "rm /tmp/x; cat lease.md",
    "python3 -c \"import shutil; shutil.copy('lease.md', '/tmp/x')\"",
  ])("lets %s pass", (command) => expect(bash(command)).toBe(false));

  it.each([
    "sed -i 's/14/30/' lease.md",
    "echo text > lease.md",
    'echo text >> "/work/docs/lease.md"',
    "echo text | tee lease.md",
    "sed -i 's|14;|30|' /work/docs/lease.md",
    "perl -pi -e 's/14/30/' lease.md",
    "cp /tmp/new.md lease.md",
    "mv /tmp/new.md '/work/docs/lease.md' && echo done",
    "dd if=/tmp/new.md of=lease.md",
    "truncate -s 0 lease.md",
    "node -e \"fs.writeFileSync('lease.md', s.replace('14', '30'))\"",
    "python3 - <<'X'\np = 'lease.md'\ns = open(p).read()\nopen(p, 'w').write(s)\nX",
    "python3 -c \"from pathlib import Path; Path('lease.md').write_text('x')\"",
    "python3 -c \"open('lease.md', 'w').write('x')\"",
    "F=/work/docs/lease.md; sed -i 's/14/30/' \"$F\"",
    'D=/work/docs; F="$D/lease.md"; echo x > "${F}"',
    "for f in lease.md; do sed -i 's/14/30/' $f; done",
    "rm lease.md",
    "python3 -c \"import os; p='lease.md'; os.remove(p)\"",
    "python3 -c \"import os; open('/tmp/x','w').write('x'); os.replace('/tmp/x', 'lease.md')\"",
    "python3 -c \"from pathlib import Path; p='lease.md'; Path(p).write_text('x')\"",
  ])("catches %s", (command) => expect(bash(command)).toBe(true));

  it("catches the edit tools on that file only", () => {
    const edit = (file_path: string) =>
      editsFileDirectly({ name: "Edit", input: { file_path } }, ["lease.md"]);
    expect(edit("/work/docs/lease.md")).toBe(true);
    expect(edit("/work/docs/other.md")).toBe(false);
    expect(edit("/work/docs/draft-lease.md")).toBe(false);
  });
});
