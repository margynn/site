Personal site built with [Hugo](https://gohugo.io).

## Commands

| Command                                        | Description                                     |
| ---------------------------------------------- | ----------------------------------------------- |
| `hugo server -D`                               | Dev server with live reload (includes drafts)   |
| `hugo server -DF`                              | Same, plus future-dated content                 |
| `hugo new content articles/<slug>/index.en.md` | New article (page bundle; `index.fr.md` for FR) |
| `hugo new content <section>/<slug>.en.md`      | New page in `projects`, `shelf`, `thoughts`     |
| `hugo --minify --cleanDestinationDir`          | Production build to `./public/`                 |
| `hugo list drafts`                             | List draft content                              |
| `hugo --printI18nWarnings`                     | Build and report missing translations           |
| `hugo config`                                  | Show resolved configuration                     |

## Syntax highlighting

Code blocks use Chroma with class-based output (`noClasses = false` in `hugo.toml`). The active theme is **onedark** — colors are in `assets/css/syntax.css`.

To switch theme, regenerate that file:

```sh
hugo gen chromastyles --style=<theme> > assets/css/syntax.css
```

Browse available themes at https://xyproto.github.io/splash/docs/
