import logger from "@ailoo/shared-libs/logger";
import { loadConfig } from "@ailoo/shared-libs/config";

loadConfig()

import authRoutes from "./routes/auth-routes.js";
app.use(authRoutes);
import accountRoutes from "./routes/account-routes.js";
app.use(accountRoutes);

import categoriesRoutes from "./routes/categories-routes.js";
app.use(categoriesRoutes);


import wccRoutes from "./routes/wcc-routes.js";
app.use(wccRoutes);
import friendlyUrlRoutes from "./routes/friendlyurl-routes.js";
app.use(friendlyUrlRoutes);



import exchangeRoutes from "./routes/exchange/exchange.routes.js";
app.use(exchangeRoutes);

import kommoRoutes from "./routes/kommo/kommo.routes.js";
app.use(kommoRoutes);



import {app} from "./server.js";


import eventsRoutes from "./routes/events-routes.js";
app.use(eventsRoutes);
import cartRoutes from "./routes/cart-routes.js";
app.use(cartRoutes);
import csRoutes from "./routes/cs/cs.routes.js";
app.use(csRoutes);
import geoRoutes from "./routes/geo-routes.js";
app.use(geoRoutes);
import checkoutRoutes from "./routes/checkout-routes.js";
app.use(checkoutRoutes);
import ordersRoutes from "./routes/orders-routes.js";
app.use(ordersRoutes);
import motorcyclesRoutes from "./routes/motorcycles-routes.js";
app.use(motorcyclesRoutes);
import productsRoutes from "./routes/products/products.routes.js";
app.use(productsRoutes);

import settingsRoutes from "./routes/account/settings/settings.routes.js";
app.use(settingsRoutes);

import profileRoutes from "./routes/account/profile/profile.routes.js";
app.use(profileRoutes);

import productsSearchRoutes from "./routes/products/search.routes.js";
app.use(productsSearchRoutes);


import blogRoutes from "./routes/blog/blog.routes.js";
app.use(blogRoutes);

import imagesRoutes from "./routes/images/images.routes.js";
app.use(imagesRoutes);

import newsletterRoutes from "./routes/newsletter/newsletter.routes.js";
app.use(newsletterRoutes);

import storesRoutes from "./routes/stores-routes.js";
app.use(storesRoutes);
import reviewRoutes from "./routes/reviews-routes.js";
app.use(reviewRoutes);
import contactRoutes  from "./routes/contact-routes.js";
app.use(contactRoutes);
import invoicesRoutes from "./routes/invoices/invoices.routes.js";
app.use(invoicesRoutes);
import paymentsRoutes from "./routes/routes.payment.confirm.js";
app.use(paymentsRoutes);

import wishlistRoutes from "./routes/account/wishlist/wishlist.routes.js";
app.use(wishlistRoutes);

import brandsRoutes from "./routes/products/brands.routes.js";
app.use(brandsRoutes);


import cacheRoutes from "./routes/cache/cache.routes.js";
app.use(cacheRoutes);


import sitemapProductRoutes from "./routes/sitemaps/products.sitemap.route.js";
app.use(sitemapProductRoutes);

import ytRoutes from "./routes/yt-routes.js";
app.use(ytRoutes);


import reviewsRoutes from "./routes/account/review/reviews.routes.js";
app.use(reviewsRoutes);

import pointsRoutes from "./routes/account/points/points.routes.js";
app.use(pointsRoutes);

import inviteAFriendRoutes from "./routes/account/invite-a-friend/invite-a-friend.routes.js";
app.use(inviteAFriendRoutes);

import avatarLookRoutes from "./routes/account/avatar-look/avatar-look.routes.js";
app.use(avatarLookRoutes);

// Preguntas y respuestas de productos: forwarded to qna.ailoo.cl
import qnaRoutes from "./routes/qna/qna.routes.js";
app.use(qnaRoutes);

import {startReviewPointsJob} from "./services/reviewPointsService.js";
import {startPointsNotificationJob} from "./services/pointsNotificationService.js";
import {startReferralJob} from "./services/referralService.js";


app.get('/', (req, res) => {

  logger.info("info: Called /: " );
  logger.error("error: Called /: " );
  res.json({
    msg: "Version 2.0.101",
    aaa: "aaa",

  });
});


app.use((err, req, res, next) => {
  logger.error("Error in express handler: " + err);
  if (err.stack != null)
    logger.error(err.stack);
  res.status(500);
  if (!res.headersSent) {
    res.json({
      error: err.message,
      stack: err.stack,
      env: process.env.NODE_ENV
    });
  }
});


app.listen(app.get("port"), () => {
  console.log(`Server is running on http://localhost:${app.get("port")}`);
  console.log(`Env: ${process.env.NODE_ENV}`);
  console.log(`Env: ${process.env.ELASTICSEARCH}`);
  startReviewPointsJob();
  startPointsNotificationJob();
  startReferralJob();
});

export default app

