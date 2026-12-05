`HEAD /health` is answered by the health route: 200 with the `application/health+json` and `Cache-Control: no-store` headers and no body, instead of falling through to the SPA's static handler.
