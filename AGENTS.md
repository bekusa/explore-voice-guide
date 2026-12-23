# Build architecture

- Nitro copies public/ unchanged (Vite's own public copy stays off); a build-only Nitro module then deletes byte-identical Explore `<slug>/index.html` twins from the built output in the `compiled` hook and checks the output-file budget. Never stage public/ into a temp folder or generate per-file glob ignores: both made the hosted build time out.
