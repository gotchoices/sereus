# cadre-host contrib

Scripts to copy to your own computer and run from there. They are not installed as commands, and cadre-host
does not need them.

| Script | What it does |
| --- | --- |
| [`cadre-tunnel`](./cadre-tunnel) | Opens a remote cadre-host's UI in your browser through an SSH tunnel |
| [`update-over-ssh`](./update-over-ssh) | Runs `cadre-host update` on one or more machines over SSH |

Both need `ssh` access to the machine as the account cadre-host runs under. Copy a script somewhere on your
`PATH` and make it executable (`chmod +x`).

## cadre-tunnel

```bash
cadre-tunnel user@my-host
```

The UI listens on the host's loopback only and has no login ([Open the local UI](https://github.com/gotchoices/sereus/blob/master/packages/cadre-host/README.md#2-open-the-local-ui)).
The script forwards the first free local port from 8765 up to the host's port 8765, waits until cadre-host
answers, and opens the browser. Several hosts can be open at once, each on its own local port. Ctrl-C closes
the tunnel. It needs `ssh`, `curl` and `lsof`, and opens the browser with `open` (macOS) or `xdg-open`.

## update-over-ssh

```bash
update-over-ssh my-host other-host         # update each host to the latest release
update-over-ssh --check my-host            # only say whether a newer release exists
```

On each host it finds cadre-host and runs its own [`cadre-host update`](https://github.com/gotchoices/sereus/blob/master/packages/cadre-host/README.md#updates),
which installs the release the way that host was installed and restarts it. A host that fails is reported, and
the others still run. It exits 1 when any host failed.

It finds cadre-host from the `systemctl --user` unit the installer wrote on Linux, which names the Node binary,
the package and the data directory. Without such a unit it runs `cadre-host` from the remote `PATH` with the
default data directory. Paths containing spaces are not supported.
