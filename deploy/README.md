# Run the public site

This is how the live site is served: a gateway and a PostgreSQL database in two containers on a small
server, behind a web server that handles HTTPS. Together they use about 150 MB of memory.

You need a Linux server with Docker, a name that points to it, and a key for at least one provider.

## 1. Settings on the server

Put them in `/opt/ai-failover/env`, readable by root only. [live.yaml](live.yaml) decides which ones are
needed. For the live site these are the address and the key of the server that has the models:

```
MODELS_URL=https://api.example.com/v1
MODELS_KEY=...
```

The first deploy adds an admin key and a database password that nobody has to choose.

## 2. The gateway

From your own computer:

```bash
SERVER=user@host ./deploy/deploy.sh
```

| Step | What it does |
|:--|:--|
| Build | Makes the image here and sends it over SSH, so the server needs no registry and no source |
| Save | Writes the database to `/opt/ai-failover/backups` and keeps the last five files |
| Start | Lets running requests finish, then starts the new version on `127.0.0.1:8300` |
| Check | Starts the version before it again if the new one does not answer within 40 seconds |

`CONFIG` chooses another config file, `PORT` another port, and `SSH_OPTIONS` adds options for `ssh`. `LINK` names
a container on the server that the gateway should reach as `http://models`, for when the models are served there.

## 3. HTTPS

For [Caddy](https://caddyserver.com), which gets the certificate by itself:

```
gateway.example.com {
	@whole not path /v1/*
	encode @whole zstd gzip
	request_body {
		max_size 1MB
	}
	reverse_proxy 127.0.0.1:8300 {
		flush_interval -1
	}
}
```

Replies are left out of the compression so that each word arrives at once. The limits for visitors count
addresses, so the web server in front must set `X-Forwarded-For` itself. Caddy does.

## Limits for visitors

They are in the `visitors` section of [live.yaml](live.yaml) and protect the provider keys. A visitor gets a
workspace with its own key, and may not ask more than 40 questions a day. All visitors together may not ask more
than 300. The gateway counts networks and not people, and stores them only as a code that changes every day.
Leave the section out, and only the owner can create teams and keys.

## Looking after it

| To | Run on the server |
|:--|:--|
| Get the admin key | `sudo grep ADMIN_KEY /opt/ai-failover/env` |
| See requests and problems | `sudo docker logs --tail 50 ai-failover` |
| Check that it answers | `curl http://127.0.0.1:8300/health` |
| Save the database now | `sudo docker exec ai-failover-db pg_dump -U gateway -Fc gateway > gateway.dump` |
| Take it down | `sudo docker stop ai-failover ai-failover-db` |

To go back to a saved database, stop the gateway while it is being replaced:

```bash
sudo docker stop ai-failover
sudo docker exec -i ai-failover-db pg_restore -U gateway -d gateway --clean < gateway.dump
sudo docker start ai-failover
```

Each request is one line of JSON in the log, with its id, team, providers, time and cost. What people write is
in neither the log nor the database.
