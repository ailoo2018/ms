import {Router} from "express";
import container from "../container/index.js";
import * as linkHelper from "@ailoo/shared-libs/helpers/LinkHelper";
import {getCategoryTabs} from "../el/category-tabs.js";

const categoryService = container.resolve('productCategoryService');

const router = Router();

router.get("/:domainId/categories/leafs", async (req, res, next) => {

  try{
    const { parentId } = req.query;
    const domainId = parseInt(req.params.domainId);

    const ids =  Array.isArray( parentId) ? parentId : [ parentId ];

    const leafs = await categoryService.leafs(ids.map(id => parseInt(id)), domainId)

    leafs.forEach(leaf => {
      leaf.url = linkHelper.getCategoryUrl(leaf)
    })
    res.json({
      categories: leafs
    })
  }catch(e){
    next(e)
  }
});

// Tabs shown above a product list: sibling categories of categoryId (see el/category-tabs.ts)
router.get("/:domainId/categories/tabs", async (req, res, next) => {
  try {
    const domainId = parseInt(req.params.domainId);
    const categoryId = parseInt(req.query.categoryId as string);

    res.json(await getCategoryTabs(categoryService, categoryId, domainId))
  } catch (e) {
    next(e)
  }
});


export default router;