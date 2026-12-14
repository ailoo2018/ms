import { Router } from "express";
 // Create a router instead of using 'app'
import { bikeClient } from "../services/bikeClient.js";
import {validateJWT} from "../server.js";
import {db as drizzleDb} from "../db/drizzle.js";
import {and, eq, sql} from "drizzle-orm";
import container from "../container/index.js";
import logger from "@ailoo/shared-libs/logger";
import {profileClient, ProfileServiceError} from "../clients/profileClient.js";

const router = Router();

const motorcylcesService = container.resolve('motorcyclesService');


router.get("/motorcycles/manufacturers", async (req, res, next) => {

  try{

    logger.info("Called motorcycles/manufacturers")

    const filterBikeWithProducts = Boolean(req.query.filterBikeWithProducts)
    const brands = await bikeClient.listBrands(filterBikeWithProducts);
    res.json(brands.filter(b => b.name !== "*"))
  }catch(err){
    next(err);
  }

})

router.get('/my-ip', async (req, res) => {
  const response = await fetch('https://api.ipify.org?format=json');
  const data = await response.json();
  res.json(data);
});


router.get("/motorcycles/models", async (req, res, next) => {

  try{

    const brandId = parseInt(req.query.brandId)
    const filterBikeWithProducts = req.query.filterBikeWithProducts === true;

    
    const models = await bikeClient.listModels(brandId, filterBikeWithProducts)
    res.json(models)
  }catch(err){
    next(err);
  }

})

router.get("/motorcycles/years", async (req, res, next) => {

  try{

    const brandId = parseInt(req.query.brandId)
    const modelId = parseInt(req.query.modelId)
    const filterBikeWithProducts = Boolean(req.query.filterBikeWithProducts)

    const models = await bikeClient.listYears(modelId, brandId, filterBikeWithProducts)
    res.json(models)
  }catch(err){
    next(err);
  }

})

router.post("/motorcycles/add-user-bike", validateJWT, async (req, res, next) => {
  try{
    const userRq = req.user;
    const motorcycle = req.body

    const userConfig = await motorcylcesService.addUserBike(userRq.id, motorcycle)


    res.json(userConfig)
  }catch(e){
    next(e)
  }
})

router.post("/motorcycles/delete-user-bike", validateJWT, async (req, res, next) => {
  try{
    const userRq = req.user;
    const motorcycle = req.body

    const config = await motorcylcesService.deleteUserBike(userRq.id, motorcycle)

    res.json(config)
  }catch(e){
    next(e)
  }
})


// ---------------------------------------------------------------- bike pictures ("Mi garaje")

const CATALOG_TTL_MS = 60 * 60_000;
const catalogCache = new Map<string, { at: number, value: Promise<any[]> }>();

/** Catalog lists change rarely and every picture request needs them: keep them an hour. */
function cachedList(key: string, load: () => Promise<any[]>): Promise<any[]> {
  const hit = catalogCache.get(key);
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.value;
  const value = load().catch(e => { catalogCache.delete(key); throw e; });
  catalogCache.set(key, {at: Date.now(), value});
  return value;
}

/**
 * Names of a catalog bike, or null if the ids are not a real brand/model/year combination.
 * Pictures are paid generations, so they are only made for bikes that exist in the catalog: the names sent to
 * profile.ailoo.cl always come from here, never from the request.
 */
async function findCatalogBike(brandId: number, modelId: number, yearId: number) {
  const brands = await cachedList("brands", () => bikeClient.listBrands(false));
  const brand = brands.find(b => Number(b.id) === brandId && b.name !== "*");
  if (!brand) return null;
  const models = await cachedList(`models:${brandId}`, () => bikeClient.listModels(brandId, false));
  const model = models.find(m => Number(m.id) === modelId);
  if (!model) return null;
  const years = await cachedList(`years:${brandId}:${modelId}`, () => bikeClient.listYears(modelId, brandId, false));
  const year = years.find(y => Number(y.id) === yearId);
  if (!year) return null;
  return {brand: String(brand.name), model: String(model.name), year: String(year.name)};
}

/**
 * Studio picture of a catalog motorcycle: GET /motorcycles/image/:brandId/:modelId/:yearId
 * Public (the same picture for everybody). The first request for a bike can take up to a minute while it is generated.
 */
router.get("/motorcycles/image/:brandId/:modelId/:yearId", async (req, res, next) => {
  try {
    const [brandId, modelId, yearId] = [req.params.brandId, req.params.modelId, req.params.yearId].map(v => parseInt(v));
    if (![brandId, modelId, yearId].every(v => v > 0))
      return res.status(400).json({code: "bad_request", message: "brandId, modelId and yearId must be numbers"});

    const bike = await findCatalogBike(brandId, modelId, yearId);
    if (!bike) return res.status(404).json({code: "not_found", message: "Esa moto no está en el catálogo"});

    const img = await profileClient.motorcycleImage(bike.brand, bike.model, bike.year, req.query.cachedOnly === "1");
    res.setHeader("Content-Type", img.mimeType);
    res.setHeader("Content-Length", img.data.length);
    // The picture of a bike does not change: let browsers and the CDN keep it
    res.setHeader("Cache-Control", "public, max-age=604800, stale-while-revalidate=86400");
    res.send(img.data);
  } catch (e: any) {
    if (e instanceof ProfileServiceError) {
      const status = e.status === 404 ? 404 : e.status === 429 ? 429 : 502;
      if (status !== 404) logger.error(`motorcycles/image: ${e.status} ${e.code} ${e.message}`);
      return res.status(status).json({code: e.code, message: "No pudimos obtener la imagen de esta moto"});
    }
    next(e);
  }
});

router.get("/motorcycles/list-user-bikes", validateJWT, async (req, res, next) => {

  try{

    const bikes = await motorcylcesService.listUserBikes(req.user.id)

    res.json(bikes)
  }catch(err){
    next(err);
  }

})


export default router;