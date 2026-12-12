#!/usr/bin/env python3
"""检查仓库公开文档、下载入口和产品验收定义。"""
from __future__ import annotations
import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path
from urllib.parse import unquote, urlparse


def without_fences(text: str) -> str:
    return re.sub(r'^```[^\n]*\n.*?^```\s*$', '', text, flags=re.M | re.S)


REPORT_PATH = Path('output/quality/DOCUMENT_CHECKS.json')
RELEASES = 'https://github.com/dongbeixiaohuo/writing-agent/releases'
ENTRY_POINTS = (
    'README.md', 'docs/README.md', 'docs/QUICKSTART_1_0.md', 'docs/CLAUDE_CODE_GUIDE.md',
    'CONTRIBUTING.md', 'tests/README.md', 'packages/writing-pack/STAGE_MAPPING.md',
    'apps/cli/examples/README.md', 'tests/evaluations/README.md',
)


def published_paths(root: Path) -> set[str] | None:
    # 从源码压缩包执行时，以包内已有文件为准。在仓库中，不能让本机保留的旧资料掩盖断链。
    if not (root / '.git').exists():
        return None
    raw = subprocess.check_output(['git', 'ls-files', '-z'], cwd=root)
    return set(raw.decode('utf-8').split('\0')) - {''}


def maintained_markdown(root: Path, tracked: set[str] | None) -> list[Path]:
    if tracked is None:
        docs = (root / 'docs').rglob('*.md')
    else:
        docs = (root / p for p in tracked if p.startswith('docs/') and p.endswith('.md'))
    entries = {root / name for name in ENTRY_POINTS}
    if tracked is not None:
        missing = set(ENTRY_POINTS) - tracked
        assert not missing, f'文档入口未跟踪: {missing}'
    return sorted(entries.union(docs))


def check_links(root: Path, file: Path, prose: str, tracked: set[str] | None) -> None:
    for link in re.findall(r'\]\(([^)]+)\)', prose):
        target = link.strip().strip('<>')
        url = urlparse(target)
        if url.scheme or not url.path:
            continue
        resolved = (file.parent / unquote(url.path)).resolve()
        assert resolved.is_relative_to(root), f'越界链接 {file}: {target}'
        assert resolved.exists(), f'缺失相对链接 {file}: {target}'
        if tracked is not None:
            path = resolved.relative_to(root).as_posix()
            if resolved.is_dir():
                assert any(p.startswith(path + '/') for p in tracked), f'目录未跟踪 {file}: {target}'
            else:
                assert path in tracked, f'文件未跟踪 {file}: {target}'


def check(root: Path) -> dict:
    root = root.resolve()
    tracked = published_paths(root)
    md_files = maintained_markdown(root, tracked)
    prd_path = root / 'docs/prd/WRITING_AGENT_1_0_PRD.md'
    prd = prd_path.read_text(encoding='utf-8')
    ats = re.findall(r'^\| (AT-\d{2}) \|', prd, flags=re.M)
    assert len(ats) == len(set(ats)) == 38, '验收定义重复或数量不符'
    assert set(ats) == {f'AT-{i:02d}' for i in range(1, 39)}
    cr002 = (root / 'docs/implementation/CR002_INTERACTIVE_COLLABORATION.md').read_text(encoding='utf-8')
    collaboration_cases = re.findall(r'^\| (C02-\d{2}) \|', cr002, flags=re.M)
    assert len(collaboration_cases) == len(set(collaboration_cases)) == 14, 'CR-002 场景缺失或重复'
    assert set(collaboration_cases) == {f'C02-{i:02d}' for i in range(1, 15)}
    requirements = re.findall(r'^(?:### |\*\*|\| )((?:F|UI-|IND-|NFR-)\d{2})\b', prd, re.M)
    groups = [('F', 14), ('UI-', 8), ('IND-', 5), ('NFR-', 14)]
    expected = {f'{prefix}{i:02d}' for prefix, count in groups for i in range(1, count + 1)}
    assert set(requirements) == expected and len(requirements) == len(expected), '产品需求编号缺失或重复'
    sources = (root / 'docs/architecture/SOURCE_BASELINE.md').read_text(encoding='utf-8')
    source_ids = re.findall(r'^\*\*\[(S\d{2})\]', sources, flags=re.M)
    assert set(source_ids) == {f'S{i:02d}' for i in range(1, 18)} and len(source_ids) == 17

    # 此处只检查已撤回的肯定式路线，历史说明和显式禁止仍允许出现。
    stale_phrases = [
        'M3 把同一个 runtime 和前端接入已有 Tauri 壳',
        '用既有 Tauri 壳分发同一 runtime 和 UI',
        'Web UI 与启动代码 | 有价值组件经审计再借鉴',
        '先保留旧 Tauri 路径，适配完成后再决定是否移动',
        '复用 React 建立本地 Web 工作台与传输边界',
    ]
    for file in md_files:
        text = file.read_text(encoding='utf-8')
        assert len(re.findall(r'^```', text, flags=re.M)) % 2 == 0, f'未闭合代码块 {file}'
        assert set(re.findall(r'\[(S\d{2})\]', text)) <= set(source_ids), f'未定义来源 {file}'
        prose = without_fences(text)
        check_links(root, file, prose, tracked)
        if file in (root / 'README.md', root / 'docs/QUICKSTART_1_0.md'):
            assert f']({RELEASES})' in prose, f'缺少固定的桌面版下载入口 {file}'
            assert RELEASES + '/' not in prose, f'下载链接应指向发布列表 {file}'
        for phrase in stale_phrases:
            assert phrase not in text, f'残留旧路线: {file}'

    files = []
    for file in sorted([*md_files, root / 'tests/check_document_pack.py']):
        content = file.read_bytes()
        files.append({'path': file.relative_to(root).as_posix(), 'bytes': len(content), 'sha256': hashlib.sha256(content).hexdigest()})
    return {
        'product_target_version': '1.0',
        'checks': {
            'maintained_documents': len(md_files),
            'requirements': len(requirements),
            'acceptance_scenarios': len(ats),
            'collaboration_acceptance_scenarios': len(collaboration_cases),
            'desktop_download_links': 'PASS',
            'markdown_code_fences_balanced': 'PASS', 'relative_document_links': 'PASS',
            'source_ids_resolved': 'PASS', 'known_superseded_positive_routes_removed': 'PASS',
        },
        'not_performed': [
            'application source transplantation', 'application tests', 'repository mutation',
            'installer build', 'live UI rendering or screenshots',
            'visual regression tests', 'real model execution', 'human usability experiment',
            'external URL availability validation'
        ],
        'files': files,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--write-report', action='store_true')
    args = parser.parse_args()
    report = check(args.root.resolve())
    if args.write_report:
        report_path = args.root / REPORT_PATH
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(report['checks'], ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
