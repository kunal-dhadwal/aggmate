// Stands in for the driver in the browser build.
import * as BSON from "bson";
export { ObjectId } from "bson";
export { BSON };
export class MongoClient {
  constructor() {
    throw new Error("Not available in the studio");
  }
}
