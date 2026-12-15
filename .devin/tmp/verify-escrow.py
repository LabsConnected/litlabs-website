import hashlib, os, json
root = r"C:\Users\litbi\litt-phone-backups-private-a0bc4e65\mobile-final-20261207\mobile-final.Eo7T7Ma5"
prefix = "mobile-final.Eo7T7Ma5/"
entries = []
with open(os.path.join(root, "ESCROW-SHA256SUMS"), "r", encoding="utf-8", errors="replace") as f:
    for line in f:
        line = line.strip()
        if not line: continue
        h, p = line.split(None, 1)
        p = p.lstrip("*").strip()
        if p.startswith(prefix): p = p[len(prefix):]
        entries.append((h.lower(), p))
verified = bad = missing = 0
badlist, misslist = [], []
for h, rel in entries:
    fp = os.path.join(root, rel.replace("/", os.sep))
    if not os.path.isfile(fp):
        missing += 1; misslist.append(rel); continue
    hh = hashlib.sha256()
    with open(fp, "rb") as fh:
        for chunk in iter(lambda: fh.read(1<<22), b""):
            hh.update(chunk)
    if hh.hexdigest() == h: verified += 1
    else: bad += 1; badlist.append(rel)
# also detect extra files on PC not in manifest
manifest_set = {p for _, p in entries}
extra = []
for dp, dn, fn in os.walk(root):
    for name in fn:
        rel = os.path.relpath(os.path.join(dp, name), root).replace(os.sep, "/")
        if rel not in manifest_set and rel != "ESCROW-SHA256SUMS":
            extra.append(rel)
print(json.dumps({"verified": verified, "bad": bad, "missing": missing,
                  "badlist": badlist, "misslist": misslist, "extra": extra}, indent=1))
