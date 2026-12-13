import "server-only";
import { getGardenPool } from "./pool";
import { GardenRepository } from "./repository";

export function getGarden(): GardenRepository {
    return new GardenRepository(getGardenPool());
}
