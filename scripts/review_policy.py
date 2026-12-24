#!/usr/bin/env python3
import argparse
import datetime as dt
import fnmatch
import json
import os
import re
import subprocess
import sys

USAGE = """Deterministic PR risk classifier backed by hard-coded gates and REVIEW.md.

Exit codes:
  0   low-risk
  10  human-required
  2   usage, git, or REVIEW.md validation error
"""

LOCKFILES = frozenset({
    "package-lock.json",
    "bun.lock",
    "bun.lockb",
    "yarn.lock",
    "pnpm-lock.yaml",
    "package.resolved",
    "cargo.lock",
    "poetry.lock",
    "uv.lock",
    "gemfile.lock",
    "composer.lock",
})

REQUIRED_SECTIONS = (
    "risk tiers",
    "human-gated paths",
    "review checklist",
    "steward limits",
)

PROD_DATA_RE = re.compile(
    r"^prod(?:uction)?(?:[-_.][^/]*)?\.(?:db|sqlite|sqlite3|jsonl|csv)$",
    re.I,
)
DEPLOY_BASENAMES = frozenset({
    "dockerfile",
    "fly.toml",
    "wrangler.toml",
    "vercel.json",
})
TRUST_EXACT = frozenset({
    "review.md",
    "scripts/verify",
    "scripts/check.sh",
    "scripts/review_policy.py",
    "scripts/make-signing-cert.sh",
    "claude/hooks/guard.py",
    "claude/scripts/self-merge.sh",
    "claude/scripts/review_policy.py",
    "claude/agent-loop/pr_steward.py",
    "install.sh",
})
TRUST_PREFIXES = (
    ".claude/skills/verify-",
    "scripts/verify.",
    "scripts/release",
    "scripts/publish",
)


def normalize_path(path):
    text = (path or "").replace("\\", "/")
    while text.startswith("./"):
        text = text[2:]
    return text.lstrip("/")


def glob_to_regex(pattern):
    pat = normalize_path(pattern)
    if pat.endswith("/"):
        pat += "**"
    out = ["^"]
    i = 0
    n = len(pat)
    while i < n:
        ch = pat[i]
        if ch == "*":
            if i + 1 < n and pat[i + 1] == "*":
                if i + 2 < n and pat[i + 2] == "/":
                    out.append("(?:.*/)?")
                    i += 3
                else:
                    out.append(".*")
                    i += 2
            else:
                out.append("[^/]*")
                i += 1
        elif ch == "?":
            out.append("[^/]")
            i += 1
        elif ch == "[":
            end = pat.find("]", i + 1)
            if end == -1:
                out.append(re.escape(ch))
                i += 1
            else:
                body = pat[i + 1:end]
                if body.startswith("!"):
                    body = "^" + body[1:]
                out.append("[" + body + "]")
                i = end + 1
        else:
            out.append(re.escape(ch))
            i += 1
    out.append("$")
    return re.compile("".join(out), re.I)


def match_glob(path, pattern):
    norm_path = normalize_path(path)
    norm_pat = normalize_path(pattern)
    if not norm_pat:
        return False
    if "**" in norm_pat or norm_pat.endswith("/"):
        return bool(glob_to_regex(norm_pat).match(norm_path))
    if "/" not in norm_pat:
        base = norm_path.rsplit("/", 1)[-1]
        return fnmatch.fnmatchcase(norm_path.lower(), norm_pat.lower()) or fnmatch.fnmatchcase(base.lower(), norm_pat.lower())
    return bool(glob_to_regex(norm_pat).match(norm_path))


def parse_review_md(path, strict=False):
    if not os.path.isfile(path):
        if strict:
            raise ValueError(f"REVIEW.md not found: {path}")
        return [], []
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
    except OSError as exc:
        raise ValueError(f"cannot read {path}: {exc}") from exc
    if not text.strip():
        raise ValueError(f"{path} is empty")

    sections = {}
    current = None
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("## "):
            current = line[3:].strip().lower()
            sections.setdefault(current, [])
        elif current is not None:
            sections[current].append(raw)

    errors = []
    for req in REQUIRED_SECTIONS:
        if req not in sections:
            errors.append(f"missing section '## {req.title()}'")

    patterns = []
    for raw in sections.get("human-gated paths", []):
        stripped = raw.strip()
        if not stripped or stripped.startswith("<!--"):
            continue
        if stripped.startswith(("- ", "* ")):
            item = stripped[2:].strip()
            m = re.match(r"^`([^`]+)`(?:\s|$)", item)
            if not m:
                errors.append(f"malformed human-gated path bullet: {stripped}")
                continue
            pat = m.group(1).strip()
            if not pat:
                errors.append("empty human-gated path pattern")
                continue
            patterns.append(pat)

    if strict and "human-gated paths" in sections and not patterns:
        errors.append("section '## Human-gated paths' has no backticked patterns")

    if strict and errors:
        raise ValueError(f"{path}: " + "; ".join(errors))
    return patterns, errors


def builtin_path_reason(path):
    norm = normalize_path(path)
    low = norm.lower()
    base = low.rsplit("/", 1)[-1]
    segs = low.split("/")

    if base == ".env" or base.startswith(".env.") or base.endswith(".env"):
        return "env file"
    if "secret" in low:
        return "secret"
    if base.endswith((".pem", ".key", ".p12")):
        return "credential"
    if low == "scripts/make-signing-cert.sh":
        return "signing script"

    if any(seg in ("migration", "migrations") for seg in segs):
        return "migration"
    if base.endswith(".sql"):
        return "sql migration"
    if PROD_DATA_RE.match(base):
        return "production data"

    if low.startswith(".github/workflows/"):
        return "ci workflow"
    if any("deploy" in seg for seg in segs):
        return "deploy"
    if base in DEPLOY_BASENAMES or base.startswith(("dockerfile.", "docker-compose")):
        return "deploy config"
    if base.endswith((".plist", ".plist.tmpl")):
        return "plist"
    if low.startswith(("scripts/release", "scripts/publish")):
        return "release script"

    if base == "review.md" or low in TRUST_EXACT:
        return "trust boundary"
    if any(low.startswith(prefix) for prefix in TRUST_PREFIXES):
        if low.startswith(".claude/skills/verify-"):
            return "verify skill"
        if low.startswith("scripts/verify."):
            return "verify command"
        return "release script"

    return None


def classify_path(path, review_patterns=(), extra_excludes=(), protected_paths=()):
    norm = normalize_path(path)
    for label, target in protected_paths:
        if norm == normalize_path(target):
            return label

    reason = builtin_path_reason(norm)
    if reason:
        return reason

    for pat in review_patterns:
        if match_glob(norm, pat):
            return f"REVIEW.md {pat}"

    for pat in extra_excludes:
        if match_glob(norm, pat):
            return f"selfMergeExclude {pat}"

    return None


def git_diff_stats(repo, base, head, two_dot=False):
    rng = f"{base}..{head}" if two_dot else f"{base}...{head}"
    names_res = subprocess.run(
        ["git", "-C", repo, "-c", "core.quotepath=false", "diff", "--no-renames", "-z", "--name-only", rng],
        capture_output=True,
    )
    if names_res.returncode != 0:
        err = names_res.stderr.decode("utf-8", "replace").strip()
        raise RuntimeError(f"git diff --name-only failed: {err}")
    files = [
        raw.decode("utf-8", "surrogateescape")
        for raw in names_res.stdout.split(b"\0")
        if raw
    ]

    num_res = subprocess.run(
        ["git", "-C", repo, "-c", "core.quotepath=false", "diff", "--no-renames", "-z", "--numstat", rng],
        capture_output=True,
    )
    if num_res.returncode != 0:
        err = num_res.stderr.decode("utf-8", "replace").strip()
        raise RuntimeError(f"git diff --numstat failed: {err}")
    added = 0
    deleted = 0
    for entry in num_res.stdout.split(b"\0"):
        if not entry:
            continue
        parts = entry.decode("utf-8", "surrogateescape").split("\t", 2)
        if len(parts) != 3:
            continue
        add_s, del_s, path = parts
        base_name = normalize_path(path).rsplit("/", 1)[-1].lower()
        if base_name in LOCKFILES:
            continue
        if add_s.isdigit():
            added += int(add_s)
        if del_s.isdigit():
            deleted += int(del_s)
    return files, added, deleted


def parse_protected_spec(spec):
    if "=" in spec:
        label, path = spec.split("=", 1)
        return label.strip() or "protected path", path.strip()
    return "protected path", spec.strip()


def evaluate(
    files,
    added=0,
    deleted=0,
    review_patterns=(),
    extra_excludes=(),
    protected_paths=(),
    max_lines=400,
    max_files=15,
    draft=False,
    fork=False,
    base_branch="",
    default_branch="",
):
    matched = []
    for path in files:
        reason = classify_path(
            path,
            review_patterns=review_patterns,
            extra_excludes=extra_excludes,
            protected_paths=protected_paths,
        )
        if reason:
            matched.append({"path": path, "reason": reason})

    reasons = []
    if matched:
        reasons.append(f"{len(matched)} human-gated path(s) matched")
    total_lines = int(added) + int(deleted)
    file_count = len(files)
    if max_lines > 0 and total_lines > max_lines:
        reasons.append(f"diff lines {total_lines} > {max_lines}")
    if max_files > 0 and file_count > max_files:
        reasons.append(f"changed files {file_count} > {max_files}")
    if draft:
        reasons.append("PR is draft")
    if fork:
        reasons.append("PR is from a fork")
    if base_branch and default_branch and base_branch != default_branch:
        reasons.append(f"base branch '{base_branch}' != default '{default_branch}'")

    risk = "human-required" if reasons else "low-risk"
    return {
        "risk": risk,
        "auto_land_allowed": risk == "low-risk",
        "files_changed": file_count,
        "lines_added": int(added),
        "lines_deleted": int(deleted),
        "lines_changed": total_lines,
        "max_lines": int(max_lines),
        "max_files": int(max_files),
        "matched_paths": matched,
        "reasons": reasons,
    }


def format_pr_comment(result, head_sha="", host="github-actions", at=None):
    stamp_time = at or dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ")
    header = f"From: pr-review-gate policy on {host}, {stamp_time}"
    lines = [
        "<!-- pr-review-gate -->",
        header,
        "",
        f"**Risk tier:** `{result['risk']}`",
        f"**Auto-landing allowed:** `{'yes' if result['auto_land_allowed'] else 'no'}`",
        f"**Diff stats:** {result['files_changed']} file(s), {result['lines_changed']} line(s) "
        f"(+{result['lines_added']} / -{result['lines_deleted']}; cap {result['max_files']} files / {result['max_lines']} lines)",
    ]
    if head_sha:
        lines.append(f"**Head:** `{head_sha[:12]}`")
    if result["reasons"]:
        lines.append("")
        lines.append("**Reasons:**")
        for r in result["reasons"]:
            lines.append(f"- {r}")
    if result["matched_paths"]:
        lines.append("")
        lines.append("**Matched human-gated paths:**")
        for item in result["matched_paths"][:25]:
            lines.append(f"- `{item['path']}` ({item['reason']})")
        if len(result["matched_paths"]) > 25:
            lines.append(f"- ... and {len(result['matched_paths']) - 25} more")
    return "\n".join(lines) + "\n"


def main(argv=None):
    ap = argparse.ArgumentParser(
        description=USAGE.splitlines()[0],
        epilog=USAGE,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    ap.add_argument("--repo", default=".", help="git repository path")
    ap.add_argument("--base", help="base git ref or SHA")
    ap.add_argument("--head", default="HEAD", help="head git ref or SHA (default: HEAD)")
    ap.add_argument("--files", nargs="*", help="explicit changed file list instead of git diff")
    ap.add_argument("--added", type=int, default=0, help="added lines when using --files")
    ap.add_argument("--deleted", type=int, default=0, help="deleted lines when using --files")
    ap.add_argument("--review-md", help="path to REVIEW.md (default: <repo>/REVIEW.md if present)")
    ap.add_argument("--require-review-md", action="store_true", help="exit 2 if REVIEW.md is missing or malformed")
    ap.add_argument("--validate-only", action="store_true", help="validate REVIEW.md only and exit 0 or 2")
    ap.add_argument("--extra-exclude", action="append", default=[], help="extra human-gated glob (repeatable)")
    ap.add_argument("--protected-path", action="append", default=[], help="protected exact path or label=path (repeatable)")
    ap.add_argument("--max-lines", type=int, default=400, help="max changed lines for low-risk (default: 400)")
    ap.add_argument("--max-files", type=int, default=15, help="max changed files for low-risk (default: 15)")
    ap.add_argument("--draft", action="store_true", help="mark PR as draft")
    ap.add_argument("--fork", action="store_true", help="mark PR as from a fork")
    ap.add_argument("--base-branch", default="", help="PR target base branch")
    ap.add_argument("--default-branch", default="", help="repo default branch")
    ap.add_argument("--json", action="store_true", dest="as_json", help="emit JSON output")
    ap.add_argument("--comment-markdown", action="store_true", help="emit sticky PR comment Markdown")
    ap.add_argument("--head-sha", default="", help="head commit SHA for comment output")
    args = ap.parse_args(argv)

    review_path = args.review_md
    if review_path is None:
        candidate = os.path.join(args.repo, "REVIEW.md")
        if os.path.isfile(candidate) or args.require_review_md or args.validate_only:
            review_path = candidate

    review_patterns = []
    if review_path is not None:
        try:
            review_patterns, _ = parse_review_md(review_path, strict=args.require_review_md or args.validate_only)
        except ValueError as exc:
            print(f"review_policy: {exc}", file=sys.stderr)
            return 2

    if args.validate_only:
        if args.as_json:
            print(json.dumps({"ok": True, "review_md": review_path, "patterns": review_patterns}))
        else:
            print(f"ok: {review_path} ({len(review_patterns)} patterns)")
        return 0

    if args.files is not None:
        files = list(args.files)
        added = args.added
        deleted = args.deleted
    else:
        if not args.base:
            print("review_policy: --base is required unless --files or --validate-only is set", file=sys.stderr)
            return 2
        try:
            files, added, deleted = git_diff_stats(args.repo, args.base, args.head)
        except RuntimeError as exc:
            print(f"review_policy: {exc}", file=sys.stderr)
            return 2

    protected = [parse_protected_spec(spec) for spec in args.protected_path]
    result = evaluate(
        files=files,
        added=added,
        deleted=deleted,
        review_patterns=review_patterns,
        extra_excludes=args.extra_exclude,
        protected_paths=protected,
        max_lines=args.max_lines,
        max_files=args.max_files,
        draft=args.draft,
        fork=args.fork,
        base_branch=args.base_branch,
        default_branch=args.default_branch,
    )

    if args.comment_markdown:
        sys.stdout.write(format_pr_comment(result, head_sha=args.head_sha))
    elif args.as_json:
        print(json.dumps(result, indent=2))
    else:
        print(f"RISK: {result['risk']}")
        for r in result["reasons"]:
            print(f"REASON: {r}")
        for m in result["matched_paths"]:
            print(f"PATH: {m['path']} ({m['reason']})")

    return 0 if result["risk"] == "low-risk" else 10


if __name__ == "__main__":
    sys.exit(main())
