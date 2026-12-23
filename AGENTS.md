# Build architecture

- Stage only retained public files in the build-only Nitro module after asset defaults resolve, preserving canonical pages and committed source; use bounded hard-link/copy work rather than thousands of per-file glob ignores to avoid quadratic scans. Nitro is the sole public copier and checks the final output-file budget.