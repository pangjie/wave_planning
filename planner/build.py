#!/usr/bin/env python3
# 组装单文件版 HTML：head + body + 内联字体 + 内联 SheetJS + core + app
# 输出：本工程顶层的 波次规划工具.html，
#       并同步部署到 ../wms/project/frontend/dist/index.html（本地服务控制台页面）
import os
import shutil
import sys
import tempfile

BASE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(BASE)
OUT = os.path.join(ROOT, "波次规划工具.html")
WMS_DIST = os.path.join(ROOT, "wms", "project", "frontend", "dist")
LOCAL_LOCATIONS = os.path.join(BASE, "location-priority.local.json")

head = open(os.path.join(BASE, "part0-head.html"), encoding="utf-8").read()
body = open(os.path.join(BASE, "part1-body.html"), encoding="utf-8").read()
core = open(os.path.join(BASE, "core.js"), encoding="utf-8").read()
app = open(os.path.join(BASE, "app.js"), encoding="utf-8").read()
vendor = open(os.path.join(BASE, "vendor", "xlsx.full.min.js"), encoding="utf-8").read()
fonts = open(os.path.join(BASE, "part2-fonts.html"), encoding="utf-8").read()

# 顺序是运行契约：SheetJS 提供 XLSX，全局业务函数由 core 定义，最后 app 绑定 DOM。
# 页面内联资源便于离线使用；不要手改产物中的脚本，否则下次构建会被覆盖。
html = (
    head.replace("</head>", fonts + "</head>", 1)
    + body
    + "\n<script>\n/* === 内联 Excel 引擎（SheetJS Community Edition 0.20.3）=== */\n"
    + vendor
    + "\n</script>\n<script>\n"
    + core
    + "\n</script>\n<script>\n"
    + app
    + "\n</script>\n</html>\n"
)

def _atomic_write(path: str, content: str) -> None:
    directory = os.path.dirname(path)
    os.makedirs(directory, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".build-", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


DEPLOY_DIST = "--dist" in sys.argv[1:]


def check() -> int:
    targets = [OUT]
    dist_index = os.path.join(WMS_DIST, "index.html")
    if DEPLOY_DIST and os.path.isdir(WMS_DIST):
        targets.append(dist_index)
    bad = []
    for path in targets:
        try:
            current = open(path, encoding="utf-8").read()
        except OSError:
            bad.append(path + " (missing)")
            continue
        if current != html:
            bad.append(path)
    if bad:
        print("构建产物与源码不一致：")
        for path in bad:
            print(" - " + path)
        return 1
    print("构建产物与源码一致")
    return 0


if "--check" in sys.argv[1:]:
    raise SystemExit(check())

_atomic_write(OUT, html)
if DEPLOY_DIST and os.path.isdir(WMS_DIST):
    _atomic_write(os.path.join(WMS_DIST, "index.html"), html)
    print(f"deployed {os.path.join(WMS_DIST, 'index.html')}")
    # 库位表是内部数据，不嵌入 HTML；只作为同源静态文件放在 dist 供页面 fetch。
    dist_locations = os.path.join(WMS_DIST, "location-priority.json")
    if os.path.isfile(LOCAL_LOCATIONS):
        shutil.copyfile(LOCAL_LOCATIONS, dist_locations)
        print(f"copied local location table -> {dist_locations}")
    elif os.path.exists(dist_locations):
        os.remove(dist_locations)
        print(f"removed stale location table: {dist_locations}")
elif DEPLOY_DIST:
    print(f"(WMS frontend/dist 不存在，跳过部署：{WMS_DIST})")

print(f"written {OUT} ({len(html)} bytes)")
