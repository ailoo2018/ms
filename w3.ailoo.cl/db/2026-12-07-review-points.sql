-- One row per review that has been evaluated for points.
-- PartyId + ProductKey are only filled in when points were awarded, so the unique key
-- allows one award per customer and product model, for life. No foreign key to review:
-- customers can delete a review, and the record must survive so it cannot be paid twice.
CREATE TABLE IF NOT EXISTS `reviewpoints` (
  `Id` int NOT NULL AUTO_INCREMENT,
  `ReviewId` int NOT NULL,
  `DomainId` int NOT NULL,
  `Status` varchar(20) NOT NULL COMMENT 'AWARDED or the reason it was not: STARS_ONLY, NO_PURCHASE, RETURNED, DUPLICATE_PRODUCT, ORDER_LIMIT, YEAR_LIMIT',
  `Points` int NOT NULL DEFAULT '0',
  `PartyId` int DEFAULT NULL,
  `ProductKey` varchar(20) DEFAULT NULL COMMENT 'M<ModelId>, or P<ProductId> when the product has no model',
  `InvoiceId` int DEFAULT NULL,
  `CustomerAccountMovementId` int DEFAULT NULL,
  `CreateDate` datetime NOT NULL,
  PRIMARY KEY (`Id`),
  UNIQUE KEY `UQ_REVPTS_REVIEW` (`ReviewId`),
  UNIQUE KEY `UQ_REVPTS_PARTYPRODUCT` (`PartyId`,`ProductKey`),
  KEY `IDX_REVPTS_INVOICE` (`InvoiceId`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;
