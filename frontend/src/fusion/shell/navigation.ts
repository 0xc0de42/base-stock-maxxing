import { none, some, type Option } from "@fusion/catalog-contracts";
import type { AssetDeploymentScope } from "../assets/views";
import type { Address } from "../core";
import { validHostAddress } from "../live/hostReads";

interface PortfolioScope {
  chainId: number;
  factory: Address;
}
type PortfolioRoute = { kind: "portfolio"; token: Address; scope: Option<PortfolioScope> };
export type FusionRoute =
  { kind: "discover" } | { kind: "launch" } | { kind: "invalid"; reason: "address" | "scope" } | PortfolioRoute;

/** A link may constrain ownership. Only configured hosts can supply a deployment or read a market. */
export function parseFusionRoute(
  { pathname, search }: Pick<Location, "pathname" | "search">,
  deployments: readonly AssetDeploymentScope[],
): FusionRoute {
  if (pathname === "/launch") return { kind: "launch" };
  if (pathname === "/") return { kind: "discover" };
  const token = /^\/portfolio\/([^/]+)$/.exec(pathname)?.[1].toLowerCase();
  if (!token || !validHostAddress(token)) return { kind: "invalid", reason: "address" };
  const params = new URLSearchParams(search);
  const chains = params.getAll("chainId"),
    factories = params.getAll("factory");
  if (!chains.length && !factories.length) return { kind: "portfolio", token, scope: none() };
  const factory = factories[0]?.toLowerCase();
  if (chains.length !== 1 || factories.length !== 1 || !validHostAddress(factory))
    return { kind: "invalid", reason: "scope" };
  const configured = deployments.find(
    (item) => String(item.chainId) === chains[0] && item.contracts.factory.toLowerCase() === factory,
  );
  return configured
    ? { kind: "portfolio", token, scope: some({ chainId: configured.chainId, factory }) }
    : { kind: "invalid", reason: "scope" };
}

export function portfolioPath(token: Address, owner?: PortfolioScope): string {
  const path = `/portfolio/${token.toLowerCase()}`;
  return owner ? `${path}?chainId=${owner.chainId}&factory=${owner.factory.toLowerCase()}` : path;
}

/** Combined hosts can resolve a share through another configured factory. Never silently rebind a scoped link. */
export function matchesPortfolioScope(route: PortfolioRoute, owner: PortfolioScope): boolean {
  return (
    route.scope.kind === "none" ||
    (route.scope.value.chainId === owner.chainId && route.scope.value.factory === owner.factory.toLowerCase())
  );
}

/** Loader copy for the page an address opens, usable before the deployment is known. */
export function startupStatusKey(pathname: string): "load.launch" | "detail.loading" | "load.loading" {
  if (/^\/launch\/?$/.test(pathname)) return "load.launch";
  return pathname.startsWith("/portfolio/") ? "detail.loading" : "load.loading";
}
