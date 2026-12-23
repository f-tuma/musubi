# Musubi Starlight documentation

This package is the canonical source for <https://musubi.pro/docs/>.

```sh
pnpm docs:dev
pnpm docs:build
```

Content lives in `src/content/docs/`; the explicit sidebar and deployment base
path live in `astro.config.mjs`. Read the
[documentation contribution guide](./src/content/docs/contributing/documentation.mdx)
before adding or reorganizing a page.

## Production route

The Dokploy application `02 - docs` serves the site through its own domain:
host `musubi.pro`, path `/docs`, port `4321`, HTTPS on, strip path off. The
`00 - server` stack also has `musubi.pro`, with path `/`. This is not a
duplicate: Traefik prefers the longer rule, and without the `/docs` domain every
documentation page is the marketing site's 404.

An uptime monitor in Rustrak requests <https://musubi.pro/docs/> every 5 minutes
and sends an e-mail after 3 failures. After deploying the docs or the website,
also run the check by hand; it covers a deep page and a stylesheet too, and
rejects a 200 from another site:

```sh
sh ops/verify-public-docs.sh
```
