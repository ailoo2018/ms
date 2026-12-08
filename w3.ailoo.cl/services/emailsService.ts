import {db as drizzleDb} from "../db/drizzle.js";
import container from "../container/index.js";
import {getFeaturesDescription} from "../helpers/product-helper.js";
import parametersClient from "./parametersClient.js";
import {OrderItemType} from "../models/domain.js";
import path from "path";
import {promises as fs} from "fs";
import ProductImageHelper from "@ailoo/shared-libs/helpers/ProductImageHelper";
import juice from "juice";
import sgMail from "@sendgrid/mail";
import {and, eq, sql} from "drizzle-orm";
import ejs from "ejs";
import {doHash} from "../utils/utils.js";
import {toLocalDbString} from "../db/localDatetime.js";


sgMail.setApiKey(process.env.SENDGRID_API_KEY);

export async function orderConfirmationHtml(orderId, domainId) {

  const order = await drizzleDb.query.saleOrder.findFirst({
    where: (saleOrder, {eq}) =>
        and(
            eq(saleOrder.id, orderId),
            eq(saleOrder.domainId, domainId),
        ),
    with: {
      paymentMethod: true,
      shipmentMethod: true,
      items: true,
      customer: {
        columns: {
          id: true,
          name: true,
        }
      },
      destinationFacility: {
        columns: {
          id: true,
          name: true,
        }
      },
      shippingAddress: {
        with: {
          comuna: true
        }
        // how can I also get comuna ej: with: comuna
      }
    },
  });
  const domainDb = await drizzleDb.query.domain.findFirst({
    where: (domain, {eq}) => eq(domain.id, domainId),
    with: {
      ownerParty: {
        columns: {
          id: true,
          name: true,
        }
      }
    },
  });

  const pitIds = order.items.filter(it => Number(it.productItemId) > 0).map(it2 => it2.productItemId);

  const productsService = container.resolve("productsService")
  const products = await productsService.findProductsByProductItems(pitIds, domainId);
  var imgHelper = new ProductImageHelper();
  for (const item of order.items) {
    if (!(Number(item.productItemId) > 0))
      continue;

    // @ts-ignore
    item.product = null

    var itemProduct = products.find(p => p.productItems.some(pit => pit.id === item.productItemId));
    if (itemProduct) {
      // @ts-ignore
      item.product = itemProduct;
      // @ts-ignore
      item.imageURL = imgHelper.getUrl(itemProduct.image, 300, domainId)
      // @ts-ignore
      item.productItem = itemProduct.productItems.find(pit => pit.id === item.productItemId)
      // @ts-ignore
      item.featureDescription = getFeaturesDescription(item.product, item.productItem);


    }
  }
  const logoParam = await parametersClient.getParameter("DOMAIN", "LOGO", domainId)
  let logo = logoParam ? logoParam.value : {};

  const emailData = {
    order: {
      number: order.id,
      paymentMethod: order.paymentMethod,
      date: order.orderDate,
      receivedBy: {
        name: order.customer ? order.customer.name : "",
      },
      shipmentMethod: order.shipmentMethod,
      items: order.items,
      shippedTo: order.shippingAddress ? {
        name: order.shippingAddress.name,
        rut: order.shippingAddress.rut,
        phone: order.shippingAddress.phone,
        email: order.shippingAddress.email,
        address: order.shippingAddress.address,
        comuna: {
          id: order.shippingAddress.comuna.id,
          name: order.shippingAddress.comuna.name,
          parent: {
            name: "Region Metropolitana"
          }
        }
      } : null,
      destination: {
        name: "Casa",
        phone: "123123",

        postalAddress: {
          address: "",
          comuna: {
            name: "",
          },
          latitude: "",
          longitude: "",
        }
      },

      paymentConfig: {
        bankAccounts: [],
      },
      shippingCost: {
        amount: 1000,
      },
      subtotal: 1000,
      total: 1000,
    },
    OrderItemType: OrderItemType,
    formatOrderDate: function (date) {
      const months = ['ene', 'feb', 'mar', 'abr', 'may', 'jun',
        'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

      // Chile wall clock, not the container's time zone (UTC in Docker).
      const [ymd, hms] = toLocalDbString(new Date(date)).split(' ');
      const [year, mm, day] = ymd.split('-');
      const month = months[Number(mm) - 1];
      const [hours, minutes] = hms.split(':');

      return `${day} ${month}. ${year} ${hours}:${minutes}`;
    },
    formatHelper: {
      toTitleCase: (str) => str.charAt(0).toUpperCase() + str.slice(1).toLowerCase(),
      formatMoney: (amount) => `$${amount.toLocaleString()}`,
      encodeUrl: (str) => encodeURIComponent(str)
    },
    domainHelper: {
      getLogo: () => logo,
      getSiteRoot: () => 'https://www.motomundi.cl'
    },
    domain: {id: 1, name: "MotoMundi", party: {name: "MotoMundi SPA"}},
    isNeto: false,
    tiempoDespacho: '3-5 días hábiles',
    hash: doHash("" + order.id),
    gmapKey: process.env.GOOGLE_MAPS_KEY || '',
    webSite: {
      templateInstance: {
        getConfigValue: key => {
          if(key === "facebook-url"){
            return "https://www.facebook.com/motomundi.la"
          }
          if(key === "instagram-url"){
            return "https://www.instagram.com/motomundi"
          }
          if(key === "youtube-url"){
            return "https://www.youtube.com/motomunditv"
          }
          if(key === "tiktok-url"){
            return "https://www.tiktok.com/motomundicl"
          }
          return "";
        }
      }
    }
  };


  const templatePath = path.join(process.cwd(), '/templates/confirmation.ejs');
  const template = await fs.readFile(templatePath, 'utf-8');
  const html = ejs.render(template, emailData);
  return { to: order.shippingAddress?.email , html };
}

export async function sendOrderConfirmationEmail( orderId, domainId) {

  const { to, html } = await orderConfirmationHtml(orderId, domainId);

  // Inline all CSS styles automatically
  // const inlinedHtml =  juice(html);

  const msg = {
    to: String(to),
    from: 'ventas@motomundi.cl',
    subject: `Tu pedido ${orderId} en Motomundi ya está en proceso 🏍️`,
    html: html
  };

  return await sgMail.send(msg);


}


