import { describe, expect, it } from "vitest";
import { parseManifest } from "../manifest.js";
import { describeEgressFinding, readEgressFindings } from "./egress-findings.js";

const LISTED = ["api.example.com", "*.cdn.example.com", "feeds.example.com:8443"];

/** The findings on a container skill with `body`, as the operator reads them. */
async function findings(
  body: string,
  { allow }: { allow: readonly string[] | null } = { allow: LISTED },
): Promise<string[]> {
  const { manifest } = parseManifest(`---
name: probe
description: a container skill
tier: container
inputs:
  type: object
  properties: {}
${allow === null ? "" : `network:\n  allow: ${JSON.stringify(allow)}`}
---
`)._unsafeUnwrap();
  return (await readEgressFindings({ manifest, body })).map(describeEgressFinding);
}

describe("readEgressFindings", () => {
  it("finds nothing in a skill whose hosts are listed and whose clients use the proxy", async () => {
    const body = `"""https://docs.elsewhere.com/feed"""
import aiohttp
import httpx
import requests
from http import HTTPStatus

BASE = "https://api.example.com/v1"

async def run(inputs, ctx):
    """https://docs.elsewhere.com/feed describes the feed."""
    requests.get("http://img.cdn.example.com/a.png")
    httpx.Client(timeout=5).get("https://feeds.example.com:8443/rss")
    async with aiohttp.ClientSession(trust_env=True) as session:
        await session.get(f"https://api.example.com/{inputs['id']}")
    return {"note": "see: https://elsewhere.com", "status": HTTPStatus.OK}
`;
    expect(await findings(body)).toEqual([]);
  });

  it("reports a manifest without a network block", async () => {
    expect(await findings("x = 1\n", { allow: null })).toEqual([
      "SKILL.md: no `network:` block, so every request would be refused",
    ]);
  });

  it.each([
    ["an unlisted host", '"https://other.example.org/x"', "no entry for 'other.example.org'"],
    ["a wildcard's apex", '"https://cdn.example.com/x"', "no entry for 'cdn.example.com'"],
    [
      "a port a bare entry does not admit",
      '"https://api.example.com:8443/x"',
      "no entry for 'api.example.com:8443'",
    ],
    [
      "a web port an entry with a port does not admit",
      '"https://feeds.example.com/x"',
      "no entry for 'feeds.example.com'",
    ],
    [
      "a host with a trailing dot",
      '"https://unlisted.example.org./path"',
      "no entry for 'unlisted.example.org'",
    ],
    [
      "a whole host that is an operand of +",
      '"https://other.example.org/" + path',
      "no entry for 'other.example.org'",
    ],
    [
      "an f-string's fixed host",
      'f"https://other.example.org/{x}"',
      "no entry for 'other.example.org'",
    ],
  ])("reports %s", async (_what, url, expected) => {
    expect(await findings(`x = 1\nu = ${url}\n`)).toEqual([
      `skill.py:2: network.allow has ${expected}`,
    ]);
  });

  it.each([
    ["an f-string's host", 'f"https://{host}/x"'],
    ["a template's host", '"https://{}.example.org/x".format(region)'],
    ["the start of a host", '"https://api." + region + ".example.org"'],
    ["a scheme alone", '"https://" + host'],
    ["a host ending in a dot", '"https://api."'],
    ["a host that is an operand of +", '"https://api" + suffix'],
    ["a host that is part of a concatenation", '"https://api" ".example.org/x"'],
  ])("claims nothing about %s, built at run time", async (_what, url) => {
    expect(await findings(`u = ${url}\n`)).toEqual([]);
  });

  it("judges a listed host with a trailing dot as the proxy does", async () => {
    expect(await findings('u = "https://api.example.com./v1"\n')).toEqual([]);
  });

  it.each([
    ["an IPv6 address", "https://[2606:4700::1111]/x", "2606:4700::1111"],
    ["a single label", "http://printer/x", "printer"],
    ["a name with an underscore", "https://my_api.example.com/x", "my_api.example.com"],
  ])("says network.allow cannot name %s", async (_what, url, host) => {
    expect(await findings(`u = "${url}"\n`)).toEqual([
      `skill.py:1: '${host}' is refused, and network.allow cannot name it`,
    ]);
  });

  it.each([
    ["private", "http://10.1.2.3/x", "10.1.2.3"],
    ["loopback", "http://127.0.0.1:8080/x", "127.0.0.1"],
    ["loopback by name", "http://localhost:3000/x", "localhost"],
    ["link-local", "http://169.254.169.254/latest", "169.254.169.254"],
    ["tailnet", "http://100.100.1.1/x", "100.100.1.1"],
    ["IPv6 unique-local", "http://[fd7a:115c:a1e0::1]/x", "fd7a:115c:a1e0::1"],
    ["another scheme's private", "redis://192.168.1.5:6379/0", "192.168.1.5"],
  ])("reports a %s address in the code", async (_what, url, host) => {
    expect(await findings(`u = "${url}"\n`)).toEqual([
      `skill.py:1: '${host}' is a private address, refused even when listed`,
    ]);
  });

  it("reports a private address in the allowlist, and in code that it lists", async () => {
    const allow = ["192.168.1.5:8123", "1.1.1.1"];
    expect(await findings('u = "http://192.168.1.5:8123/api"\n', { allow })).toEqual([
      "SKILL.md: network.allow lists '192.168.1.5:8123', a private address, refused even when listed",
      "skill.py:1: '192.168.1.5' is a private address, refused even when listed",
    ]);
  });

  it("reads an allowlist entry in any case", async () => {
    expect(await findings("x = 1\n", { allow: ["printer.LOCALHOST"] })).toEqual([
      "SKILL.md: network.allow lists 'printer.LOCALHOST', a private address, refused even when listed",
    ]);
  });

  it.each([
    ["import psycopg", "psycopg has no route"],
    ["from smtplib import SMTP", "smtplib has no route"],
    ["import paramiko as ssh", "paramiko has no route"],
    ["from socket import *", "socket has no route"],
    ["import websockets.sync.client", "websockets has no route"],
    ["from google.cloud import firestore", "google.cloud.firestore has no route"],
    ["import grpc", "grpc has no route"],
    ["import http.client", "http.client does not use the proxy"],
    ["from http import client", "http.client does not use the proxy"],
    ["import httplib2", "httplib2 does not use the proxy"],
    ["from googleapiclient.discovery import build", "googleapiclient does not use the proxy"],
    ["import stripe", "stripe does not trust the proxy's certificates"],
  ])("reports `%s`", async (statement, expected) => {
    expect(await findings(`${statement}\n`)).toEqual([
      expect.stringContaining(`skill.py:1: ${expected}`),
    ]);
  });

  it.each([
    ["import aiohttp", "aiohttp.ClientSession()", "aiohttp.ClientSession"],
    ["import aiohttp", "aiohttp.ClientSession(trust_env=False)", "aiohttp.ClientSession"],
    ["from aiohttp import ClientSession as S", "S()", "aiohttp.ClientSession"],
    ["import aiohttp", 'aiohttp.request("GET", u)', "aiohttp.request"],
    ["import httpx", "httpx.Client(transport=t)", "httpx.Client"],
    ["import httpx as h", "h.AsyncClient(transport=t)", "httpx.AsyncClient"],
    ["import httpx", "httpx.Client(trust_env=False)", "httpx.Client"],
    ["import httpx", "httpx.AsyncClient(trust_env=False)", "httpx.AsyncClient"],
    ["import httpx", "httpx.get(u, trust_env=False)", "httpx.get"],
    ["import httpx", 'httpx.stream("GET", u, trust_env=False)', "httpx.stream"],
    ["import urllib3", "urllib3.PoolManager()", "urllib3.PoolManager"],
  ])("reports `%s` with `%s`", async (statement, call, target) => {
    expect(await findings(`${statement}\nc = ${call}\n`)).toEqual([
      expect.stringContaining(`skill.py:2: ${target} does not use the proxy`),
    ]);
  });

  it.each(["httpx.Client(transport=None)", "httpx.Client(trust_env=True)", "httpx.get(u)"])(
    "finds nothing in `%s`",
    async (call) => {
      expect(await findings(`import httpx\nc = ${call}\n`)).toEqual([]);
    },
  );

  it.each([
    ["import httplib2", /trusts its own CA list \(HTTPLIB2_CA_CERTS\)/],
    ["import googleapiclient", /trusts its own CA list \(HTTPLIB2_CA_CERTS\)/],
    ["import http.client", /does not read the proxy variables.*set_tunnel/],
  ])("says what `%s` needs", async (statement, reason) => {
    expect(await findings(`${statement}\n`)).toEqual([expect.stringMatching(reason)]);
  });

  it("reports a raw asyncio connection", async () => {
    expect(await findings("import asyncio\nasyncio.open_connection(h, 1)\n")).toEqual([
      expect.stringContaining("skill.py:2: asyncio.open_connection has no route"),
    ]);
  });

  it("reads a call by its import, not by its name", async () => {
    expect(
      await findings("import mine as aiohttp\naiohttp.ClientSession()\nPoolManager()\n"),
    ).toEqual([]);
  });

  it("orders what it finds in the code by line", async () => {
    const body = 'import socket\nu = "https://a.org/"\nimport grpc\n';
    expect((await findings(body)).map((f) => f.split(": ")[0])).toEqual([
      "skill.py:1",
      "skill.py:2",
      "skill.py:3",
    ]);
  });

  it("reports each line once", async () => {
    const body = 'import socket, socket\nu = ["https://a.org/1", "https://a.org/2"]\n';
    expect(await findings(body)).toHaveLength(2);
  });
});
