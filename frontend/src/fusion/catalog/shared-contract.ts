/** Public migration boundary. Existing components keep their legacy adapter until Claude wires the new hook. */
export { decodeCatalogResponse, catalogSettledState } from "@fusion/catalog-contracts";
export type {
  CatalogRow,
  CatalogPage,
  CatalogQuery,
  CatalogSnapshot,
  CatalogReadState,
  CatalogReadError,
  CatalogClient,
  CatalogHookValue,
  UseCatalog,
} from "@fusion/catalog-contracts";
