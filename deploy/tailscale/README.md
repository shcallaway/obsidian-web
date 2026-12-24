# Tailscale sidecar (optional example)

The sidecar lives in [`tailnet/`](../../tailnet) (a platform that builds from a subdirectory points its root
directory there). It puts obsidian-web on a private [Tailscale](https://tailscale.com) network so only your
devices can reach it, with an HTTPS certificate for `https://<TS_HOSTNAME>.<your-tailnet>.ts.net`.

1. Enable HTTPS in your tailnet's DNS settings, and create a tag (for example `tag:obsidian-web`) with an
   owner in your ACL policy. Set `TS_TAGS` to it.
2. Create an auth key or OAuth client allowed to register that tag.
3. Run the image next to the viewer, with a volume at `/var/lib/tailscale`:

```sh
docker build -t obsidian-web-tailscale tailnet
docker run -d --name obsidian-web-tailscale --restart unless-stopped \
  --network <network of the viewer> -v obsidian-web-ts:/var/lib/tailscale \
  -e TS_AUTHKEY=tskey-... -e TS_HOSTNAME=vault -e TS_TAGS=tag:obsidian-web -e UPSTREAM=viewer:8080 \
  obsidian-web-tailscale
```

Do not publish the viewer's own port when you use this: the sidecar reaches it over the Docker network.
The variables the script reads are documented at the top of `tailnet/entrypoint.sh`.
