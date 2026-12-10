CREATE TABLE IF NOT EXISTS order_payments (
  order_id INT NOT NULL,
  payment_status ENUM('UNPAID', 'PAID') NOT NULL DEFAULT 'UNPAID',
  confirmed_at DATETIME NULL,
  PRIMARY KEY (order_id),
  CONSTRAINT fk_order_payments_order
    FOREIGN KEY (order_id) REFERENCES orders (order_id)
    ON DELETE CASCADE
) ENGINE=InnoDB;
