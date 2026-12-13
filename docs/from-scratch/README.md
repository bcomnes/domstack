---
layout: docs
docsOrder: 15
handlebars: false
---

# domstack from scratch

To start without the app generator, install domstack and create a page yourself.
Use [Node.js](https://nodejs.org/) LTS or newer.

In a new project directory:

```sh
npm init -y
npm install --save-dev @domstack/static
mkdir src
```

Create `src/page.md`:

```markdown
# Hello, web

This page is built with domstack.
```

Build the site:

```sh
npx domstack
```

The generated page is `public/index.html`, rendered with the bundled default layout and stylesheet.
`npx domstack build` is an explicit alias for the default build.
Run `npx domstack watch` to rebuild on changes, then open the local development server's URL for live reload.
Use `npx domstack watch --no-serve` to watch without a server, or `npx domstack serve` to build once and preview production output without watching or live reload.
See the [CLI reference](../cli/) for command options and ejecting the defaults.
