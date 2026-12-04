# ChatGPT web and remote HTTP

Read for a remote host deployment. Provide a reachable HTTPS endpoint and
host-supported authentication. Set `PUBLIC_BASE_URL` to the deployed origin and
run `npm run configure -- https://YOUR_SERVICE_ORIGIN` from the built plugin root
to update packaged connections.

Verify endpoint health and actual host tool availability separately. Local
installation does not establish remote deployment, authentication or Blender
connectivity. Keep credentials out of manifests and Git.
