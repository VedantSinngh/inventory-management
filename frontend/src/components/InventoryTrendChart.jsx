import React from 'react';
import { Line } from 'react-chartjs-2';
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
  Legend,
  Filler
} from 'chart.js';

ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
  Legend,
  Filler
);

const InventoryTrendChart = ({ products, orders }) => {
  /**
   * Total units on hand at the end of each of the last 30 days, RECONSTRUCTED from
   * real orders: walk back from today's stock and undo every order created after that
   * day. In this app stock changes when an order is created (sales −, purchases +) and
   * is reversed on cancellation, so cancelled orders are skipped. Purchase orders
   * created by the replenishment agent don't move stock until received, so they are
   * skipped too. Manual stock edits and cycle-count adjustments are not in the order log,
   * so days before such an edit are off by its size: an approximation, not an audited ledger.
   *
   * (The previous version drew today's total plus Math.sin + Math.random noise.)
   */
  const generateTrendData = () => {
    const DAY = 24 * 60 * 60 * 1000;
    const currentTotal = products.reduce((sum, p) => sum + (p.stock || 0), 0);
    const productIds = new Set(products.map((p) => String(p._id)));
    const movesStock = (o) =>
      o.status !== 'CANCELLED' && !/replenishment order/i.test(o.notes || '');

    // Signed stock change per order (+ purchase, − sale), restricted to listed products
    const changes = (orders || []).filter(movesStock).map((o) => {
      const qty = (o.items || [])
        .filter((it) => productIds.has(String(it.product?._id || it.product)))
        .reduce((s, it) => s + (it.quantity || 0), 0);
      return { at: new Date(o.createdAt).getTime(), delta: o.type === 'PURCHASE' ? qty : o.type === 'SALES' ? -qty : 0 };
    });

    const labels = [];
    const days = [];
    const today = new Date();
    for (let i = 29; i >= 0; i--) {
      const dayEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i, 23, 59, 59, 999).getTime();
      labels.push(new Date(dayEnd).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }));
      const changedSince = changes.filter((c) => c.at > dayEnd).reduce((s, c) => s + c.delta, 0);
      days.push(Math.max(0, currentTotal - changedSince));
    }
    return { labels, data: days };
  };

  const { labels, data } = generateTrendData();

  const chartData = {
    labels,
    datasets: [
      {
        label: 'Total Stock Units',
        data,
        borderColor: 'var(--color-accent)',
        backgroundColor: 'rgba(59, 130, 246, 0.1)',
        fill: true,
        tension: 0.4,
        pointBackgroundColor: 'var(--color-accent)',
        pointBorderColor: 'var(--color-bg-card)',
        pointBorderWidth: 2,
        pointRadius: 4,
        pointHoverRadius: 6
      }
    ]
  };

  const options = {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: {
        display: true,
        labels: {
          color: 'var(--color-text-secondary)',
          font: { size: 12, weight: '500' },
          usePointStyle: true,
          padding: 15
        }
      },
      tooltip: {
        backgroundColor: 'var(--color-bg-primary)',
        titleColor: 'var(--color-text-heading)',
        bodyColor: 'var(--color-text-secondary)',
        borderColor: 'var(--color-border)',
        borderWidth: 1,
        padding: 12,
        displayColors: true,
        callbacks: {
          label: (context) => `Stock: ${Math.round(context.parsed.y)} units`
        }
      }
    },
    scales: {
      x: {
        grid: { display: false },
        ticks: { color: 'var(--color-text-muted)', font: { size: 11 } }
      },
      y: {
        beginAtZero: true,
        grid: { color: 'var(--color-border)', drawBorder: false },
        ticks: { color: 'var(--color-text-muted)', font: { size: 11 } }
      }
    }
  };

  return (
    <div className="card" style={{ height: '400px' }}>
      <h3 style={{ fontSize: '18px', fontWeight: '600', marginBottom: '20px', textTransform: 'uppercase' }}>
        📈 Inventory Trend (30 Days)
      </h3>
      <p style={{ fontSize: '12px', color: 'var(--color-text-muted)', margin: '-12px 0 12px' }}>
        Units on hand, reconstructed from orders (excludes manual adjustments)
      </p>
      <Line data={chartData} options={options} />
    </div>
  );
};

export default InventoryTrendChart;
