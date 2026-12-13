<h1 id="domstack"><picture><source media="(prefers-color-scheme: dark)" srcset="./site/logos/domstack-bosch-penwork-night-og.jpg"><img src="./site/logos/domstack-bosch-penwork-og.jpg" alt="domstack" width="1200"></picture></h1>

[![npm version](https://img.shields.io/npm/v/@domstack/static/latest.svg)](https://www.npmjs.com/package/@domstack/static/v/latest)
[![Actions Status](https://github.com/bcomnes/domstack/workflows/tests/badge.svg)](https://github.com/bcomnes/domstack/actions)
[![Coverage Status](https://coveralls.io/repos/github/bcomnes/domstack/badge.svg?branch=master)](https://coveralls.io/github/bcomnes/domstack?branch=master)

[dom](https://developer.mozilla.org/en-US/docs/Web/API/Document_Object_Model)stack builds static websites and multi-page apps from [HTML](https://developer.mozilla.org/en-US/docs/Web/HTML), [CSS](https://developer.mozilla.org/en-US/docs/Web/CSS), and [JavaScript](https://developer.mozilla.org/en-US/docs/Web/JavaScript) and aims to help you make websites using the [web platform](https://developer.mozilla.org/en-US/docs/Web) as a freeform canvas.
It's a [command line developer tool](https://en.wikipedia.org/wiki/Command-line_interface) appropriate for advanced technical users as well as beginners who are interested in learning web fundamentals.
No special syntax to learn.
No editor plugins to install.
No complex configuration files to learn.
Just create pages in a directory, and domstack builds your site.

It's built around [Node.js](https://nodejs.org/) and [esbuild](https://esbuild.github.io/), with a bunch of expected features that are there when you need them and stay out of the way when you don't.

It excels at minimal single-page websites, personal websites, portfolios or blogs, small business websites, as well as sophisticated documentation websites with hundreds of thousands of Markdown documents.

[Documentation](docs/) · [Examples](docs/example-projects/) · [v12 migration guide](docs/migrations/v12-migration.md) · [Discord](https://discord.gg/AVTsPRGeR9)

`domstack` supports:

- A natural [filesystem-based router](docs/pages/#page-files)
- Reusable and composable [layouts](docs/layouts/) with library-agnostic [templating systems](docs/layouts/#custom-layout-renderers)
- [Markdown pages with frontmatter](docs/pages/#md-pages) with template support
- [HTML pages](docs/pages/#html-pages) (with template support)
- [TS/JS pages](docs/pages/#ts-pages) (pages generated with anything you want)
- A comprehensive [variable cascade system](docs/pages/#variables) (global, layout, and page variables)
- [Colocated page assets](docs/assets/#static-assets), styles, and browser code
- [Draft pages](docs/pages/#draft-pages) for blogs or WIP pages
- Reusable [composition pages](docs/advanced/composition-pages/) for advanced multi-slide pages
- A [live-reloading development server](docs/cli/#usage) (with cross-device sync and debugging tools)
- Fast builds
- Faster [incremental rebuilds](docs/implementation/#watch-mode) with advanced dependency tracking and caching
- [esbuild](docs/settings/#esbuildsettingsts)-based [page](docs/pages/#page-client-bundles), [layout](docs/layouts/#layout-client-bundles), and [global client bundling](docs/global-bundles/#global-client-bundles) ([TSX/JSX supported](docs/pages/#tsx))
- [esbuild](docs/settings/#esbuildsettingsts)-based [page](docs/pages/#page-styles), [layout](docs/layouts/#layout-styles), and [global CSS bundling](docs/global-bundles/#global-styles)
- Zero abstraction content pages (the framework doesn't pollute your writing if you ever decide to move frameworks)
- [Global page data](docs/data/) for efficient indexes, navigation, and feeds
- Expressive (optional) [TypeScript support](docs/typescript/)
- A comprehensive [build manifest](docs/advanced/output-manifest/) (for offline MPA support)
- Framework-native [service worker support](docs/workers/#service-workers) including esbuild-based bundling
- Framework-native [web worker support](docs/workers/#web-workers) including esbuild-based bundling
- [Page generators](docs/generation/#generated-pages): generate pages from other pages
- [Template generators](docs/generation/#templates): generate anything from pages
- [Test helpers](docs/api/#test-builds)
- A [create-app starter](https://github.com/bcomnes/create-domstack-app#readme) for new projects
- A [default layout and stylesheet](docs/layouts/#the-default-rootlayoutts) if none are provided
- [Ejectable defaults](docs/cli/#domstack-eject) for customization
- Extensive [examples](docs/example-projects/), [docs](docs/), and a [cookbook](docs/cookbook/)

## Core concepts

`domstack` builds pages from a `src` directory into a destination directory (default: `public`).
The path of the page in `src` determines the URL the page is available at in the final build.
This design makes your site's directory structure a natural file system router, without any additional mechanism or framework indirection.

Given this source:

```text
src/
├── page.md                   # The home page
├── style.css                 # Styles scoped to the home page
├── client.ts                 # Browser code loaded by the home page
├── layouts/
│   ├── root.layout.ts        # The default layout for every page
│   └── blog.layout.ts        # An optional layout selected by page variables
├── globals/
│   ├── global.css            # Styles loaded by every page
│   ├── global.client.ts      # Browser code loaded by every page
│   └── global.vars.ts        # Variables available to every page and layout
├── about/
│   └── page.md               # The /about/ page
├── interactive/
│   ├── page.html             # The /interactive/ page
│   └── client.tsx            # Page-scoped browser UI written with JSX
└── blog/
    ├── page.ts               # The /blog/ page
    └── first-post/
        ├── README.md         # The /blog/first-post/ page
        └── diagram.svg       # A static asset colocated with the post
```

`domstack` produces output resembling the following (generated bundle hashes will vary):

```text
public/
├── index.html                # Home content rendered through root.layout.ts
├── style-ABC123.css          # Bundle built from the home page's style.css
├── client-ABC123.js          # Bundle built from the home page's client.ts
├── globals/
│   ├── global-ABC123.css     # Site-wide bundle built from global.css
│   └── global.client-ABC123.js # Site-wide bundle built from global.client.ts
├── about/
│   └── index.html            # About content rendered through root.layout.ts
├── interactive/
│   ├── index.html            # Loads the bundle built from client.tsx
│   └── client-ABC123.js      # Approximate output name for the TSX bundle
└── blog/
    ├── index.html            # Blog content rendered through the selected layout
    └── first-post/
        ├── index.html        # Post content rendered through the selected layout
        └── diagram.svg       # Copied alongside the page that uses it
```

A [page](docs/pages/) directory contains a `page.md`, `page.html`, or `page.ts` file.
`README.md` may be used instead of `page.md`, making the source tree a browsable CMS on GitHub or the other forges.

Pages can also have colocated assets:

- `style.css` for page-specific styles
- `client.ts` or `client.tsx` for page-specific browser code
- `page.vars.ts` for page variables
- `*.worker.ts` for web workers
- Other [static assets](docs/assets/#static-assets), except files reserved for processing (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.css`, `.html`, and `.md`)

> [!NOTE]
> Wherever you see `.ts` being used, you can also use `.js`.
Type checking is supported in both file types.
See [Supported file types](docs/typescript/#supported-file-types) for all available extensions.

[Layouts](docs/layouts/) wrap page content in complete HTML documents.
The `root` layout is the default, while pages can select another layout through the `layout` page variable.
Global entry files can live anywhere under `src`: `global.css` and `global.client.ts` are included on every page, while `global.vars.ts` provides default variables that pages can override.

`domstack` ships with sane defaults, so you can point it at a standard [Markdown-documented repository](https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github) and build a website with [near-zero preparation](https://github.com/bcomnes/domstack/tree/master/examples/default-layout).

## Installation and first build

Use [Node.js](https://nodejs.org/) LTS or newer.

### Create a new app

Start a new project with the [domstack starter](https://github.com/bcomnes/create-domstack-app#readme):

```sh
npm create @domstack/app@latest my-app
cd my-app
npm start
```

The starter prompts for TypeScript or JavaScript and optional JSX, Tailwind CSS, and deployment support.
It installs dependencies and copies domstack's default layout, global stylesheet, and client script into `src/` for customization.
Open the development server's URL and edit `src/page.md` to see changes with live reload.

Stop the development server with Ctrl+C, then build the site into `public/`:

```sh
npm run build
```


See the [starter options](https://github.com/bcomnes/create-domstack-app#options) for non-interactive setup and other choices.

To set up a project without the generator, see [domstack from scratch](docs/from-scratch/).

## Links

- [Documentation](docs/)
- [About](docs/about/)
- [Examples](docs/example-projects/)
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md)
- [Dependency graph](dependencygraph.svg)
- [fragtml documentation](https://github.com/bcomnes/fragtml#readme)
- [Historical v11 migration guide](docs/migrations/v11-migration.md)

## License

[MIT](LICENSE)
