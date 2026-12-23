#!/bin/sh
# Verifies that the public documentation is reachable and is really the docs
# site: the index, a deep page and a stylesheet the index links. The marketing
# site answers any path the docs route does not claim, so a page counts only
# with a 200 and Starlight's generator tag.
# Run by hand after deploying the docs or the website.
set -eu

origin=${1:-https://musubi.pro}

fetch() {
	curl --fail --silent --show-error --max-time 20 "$origin$1" || {
		printf 'FAIL %s%s\n' "$origin" "$1" >&2
		exit 1
	}
}

page() {
	body=$(fetch "$1")
	printf '%s' "$body" | grep -Fq 'content="Starlight ' || {
		printf 'FAIL %s%s is not a documentation page\n' "$origin" "$1" >&2
		exit 1
	}
	printf 'ok   %s\n' "$1"
}

page /docs/guides/self-hosting/
page /docs/

stylesheet=$(printf '%s' "$body" | grep -oE '/docs/_astro/[^"]+\.css' | head -n 1)
[ -n "$stylesheet" ] || {
	printf 'FAIL %s/docs/ links no stylesheet\n' "$origin" >&2
	exit 1
}
fetch "$stylesheet" >/dev/null
printf 'ok   %s\n' "$stylesheet"
