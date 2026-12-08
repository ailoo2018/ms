import {Router} from "express";
import container from "../../container/index.js";
import {getQueryDescription, getTireFinder, MOTOMUNDI_ORDER, search} from "../../el/search.js";
import logger from "@ailoo/shared-libs/logger";

const router = Router(); // Create a router instead of using 'app'

router.get("/:domainId/products/collections/:collectionId", async (req, res, next) => {

  try {
    const domainId = parseInt(req.params.domainId);
    let { collectionId, limit } = req.params;

    if(limit)
      limit = parseInt(limit);
    if(!limit)
      limit = 20

    const criteria = {
      collectionId: collectionId,
      categories: [],
      brands: [],
      tags: [],
      limit: limit,
      bike: null,
      offset: 0,
    }


    const sRs = await search(criteria, domainId)

    res.json(sRs)

  } catch (e) {
    next(e)
  }
})

const categoryService = container.resolve('productCategoryService');


router.post("/:domainId/products/search", async (req, res, next) => {
  try {
    // var {categoryId, brandId, collectionId, sword, limit, offset} = req.query;
    var rq = req.body;
    const domainId = parseInt(req.params.domainId);

    let limit = rq.limit ? parseInt(rq.limit) : 60;
    let offset = rq.offset ? parseInt(rq.offset) : 0;


    const criteria = {
      sword: rq.sword ? rq.sword : null,
      collectionId: rq.collectionId ? rq.collectionId : null,
      categories: [],
      colors: [],
      brands: [],
      sizes: [],
      tags: [],
      limit: limit,
      offset: offset,
      bike: null,
      models: [],
      minDiscount: 0,
      // default "Orden Motomundi"; collections keep their previous default (brand, name)
      orderBy: rq.collectionId ? "name:asc" : MOTOMUNDI_ORDER,
      debug: rq.debug ? true : false,
      tireSpec: null,
      minPrice: null,
      maxPrice: null,
    }



    if (rq.categoryId && rq.categoryId.length > 0)
      criteria.categories.push(parseInt(rq.categoryId));
    else if (rq.categories)
      criteria.categories = rq.categories;

    if (rq.brandId && rq.brandId.length > 0)
      criteria.brands.push(parseInt(rq.brandId));
    else if (rq.brands)
      criteria.brands = rq.brands;

    if(rq.minDiscount)
      criteria.minDiscount = parseInt(rq.minDiscount);
    if (rq.tags)
      criteria.tags = rq.tags;
    if (rq.sizes)
      criteria.sizes = rq.sizes;
    if (rq.models)
      criteria.models = rq.models;
    if (rq.colors)
      criteria.colors = rq.colors;
    if (rq.bike) {
      criteria.bike = rq.bike;
      criteria.orderBy = "motoOrderWeight";
    }

    if(rq.orderBy)
      criteria.orderBy = rq.orderBy

    if (rq.tireSpec)
      criteria.tireSpec = rq.tireSpec

    // price range in CLP (inclusive), e.g. gift budgets on the home page
    const minPrice = parseInt(rq.minPrice)
    const maxPrice = parseInt(rq.maxPrice)
    if (minPrice > 0)
      criteria.minPrice = minPrice
    if (maxPrice > 0)
      criteria.maxPrice = maxPrice




    const sRs : any = await search(criteria, domainId)


    res.json(sRs)
  } catch (e) {
    next(e)
  }
})

// Dropdown values (width / aspect ratio / rim size) for the tire finder of a category list.
router.get("/:domainId/products/search/tire-finder", async (req, res, next) => {
  try {
    const domainId = parseInt(req.params.domainId);
    const categoryId = parseInt(req.query.categoryId as string);

    res.json(await getTireFinder(categoryId, domainId))
  } catch (e) {
    next(e)
  }
})

export default router;