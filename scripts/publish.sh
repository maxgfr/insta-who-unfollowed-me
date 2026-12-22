#!/bin/bash
# Publishes the version of package.json to npm, only from the commit of its tag,
# and only when the registry clearly says that it does not have it yet.
set -euo pipefail

name="$(node -p "require('./package.json').name")"
version="$(node -p "require('./package.json').version")"
tag="v$version"

# Not `npm view`: it fails in the same way for a missing version and an outage
status="$(curl --silent --show-error --max-time 30 --retry 3 --output /dev/null \
  --write-out '%{http_code}' "https://registry.npmjs.org/$name/$version")" ||
  status="no answer"

case "$status" in
  200)
    echo "$name@$version is already on npm: nothing to publish"
    exit 0
    ;;
  404) ;;
  *)
    echo "::error::Cannot tell whether npm has $name@$version ($status): nothing was published. Run this workflow again on $tag"
    exit 1
    ;;
esac

commit="$(git rev-parse --verify --quiet "refs/tags/$tag^{commit}")" || commit=""

if [ "$commit" != "$(git rev-parse HEAD)" ] || ! git diff --quiet HEAD; then
  echo "::error::$name@$version is not on npm, and this is not the code of $tag: nothing was published. Use \"Run workflow\" on the tag $tag"
  exit 1
fi

npm publish
