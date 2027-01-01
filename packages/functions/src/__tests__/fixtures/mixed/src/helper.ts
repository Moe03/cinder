import { logger } from "firebase-functions";

export function helper(): string {
  logger.debug("helper called");
  return "from helper";
}
