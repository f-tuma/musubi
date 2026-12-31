import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The Dokploy deployment shares one Docker network with every other app on the
// host. Only the gateway may sit on it; the API meets Prometheus on a network
// of its own, so nothing else on the host reaches the API past the gateway.
const COMPOSE = new URL("../docker-compose.dokploy.yml", import.meta.url);

/**
 * Reads the block-style YAML subset the Compose file uses: nested mappings by
 * indentation, `key: value` scalars and `- item` lists. Anything else under a
 * key it is asked about fails the test rather than being misread.
 */
function readBlocks(source) {
  const root = {};
  const stack = [{ indent: -1, node: root }];
  for (const raw of source.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    while (stack.at(-1).indent >= indent) stack.pop();
    const parent = stack.at(-1);
    const text = line.trim();
    if (text.startsWith("- ")) {
      if (!Array.isArray(parent.list)) parent.list = parent.owner[parent.key] = [];
      parent.list.push(text.slice(2).trim());
      continue;
    }
    const match = /^([^:]+):(?:\s+(.*))?$/.exec(text);
    if (!match) continue;
    const [, key, value] = match;
    if (value !== undefined && value !== "") {
      parent.node[key] = value === "{}" ? {} : value;
      continue;
    }
    const node = {};
    parent.node[key] = node;
    stack.push({ indent, node, owner: parent.node, key });
  }
  return root;
}

const compose = readBlocks(readFileSync(COMPOSE, "utf8"));

test("only the gateway joins the shared Dokploy network", () => {
  const onShared = Object.entries(compose.services)
    .filter(([, service]) => service.networks && "dokploy-network" in service.networks)
    .map(([name]) => name);
  assert.deepEqual(onShared, ["gateway"]);
});

test("the API meets Prometheus on its own network under the metrics alias", () => {
  const { networks } = compose.services.api;
  assert.deepEqual(Object.keys(networks).sort(), ["default", "metrics", "syncd"]);
  assert.deepEqual(networks.metrics.aliases, ["musubi-api"]);
  assert.deepEqual(networks.default.aliases, ["musubi-api-internal"]);
  // Nobody else in the project needs the metrics network.
  for (const [name, service] of Object.entries(compose.services)) {
    if (name !== "api") assert.ok(!service.networks || !("metrics" in service.networks), name);
  }
});

test("the metrics network has a fixed name, is created here and has no route out", () => {
  assert.deepEqual(compose.networks.metrics, {
    name: "${MUSUBI_METRICS_NETWORK:-musubi-metrics}",
    internal: "true",
  });
  assert.deepEqual(compose.networks["dokploy-network"], { external: "true" });
});

test("only the API reaches musubi-syncd, which is off by default", () => {
  for (const file of ["docker-compose.yml", "docker-compose.api.yml", "docker-compose.dokploy.yml"]) {
    const { services, networks } = readBlocks(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
    const { syncd } = services;
    assert.equal(syncd.profiles, "[syncd]", file);
    assert.ok(!syncd.ports && !syncd.env_file, file);
    assert.deepEqual(Object.keys(syncd.networks), ["syncd", "syncd-egress"], file);
    assert.deepEqual(networks.syncd, { internal: "true" }, file);
    const beside = Object.keys(services).filter((name) => name !== "syncd" && Object.keys(services[name].networks ?? {})
      .some((network) => network.startsWith("syncd")));
    assert.deepEqual(beside, ["api"], file);
    assert.ok("default" in services.api.networks, file);
  }
});
