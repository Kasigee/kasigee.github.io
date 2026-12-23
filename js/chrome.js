// Shared by every page: the header and full-screen menu, reveal-on-scroll, the year in the footer,
// and the email address, which is assembled here to keep it away from scrapers.
const REDUCE = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
document.documentElement.classList.add('js');

// Email: write the address in, and let the Copy button copy it.
let address = '';
for (const link of document.querySelectorAll('[data-email]')) {
  address = [link.dataset.user, link.dataset.domain].join('@');
  const subject = link.dataset.subject ? `?subject=${encodeURIComponent(link.dataset.subject)}` : '';
  link.href = `mailto:${address}${subject}`;
  link.textContent = address;
}
for (const button of document.querySelectorAll('[data-copy-email]')) {
  button.addEventListener('click', () => {
    const selectIt = () => {
      const link = button.parentElement.querySelector('[data-email]');
      if (link) getSelection().selectAllChildren(link);
      button.textContent = 'Selected: press Ctrl+C';
    };
    if (!navigator.clipboard) return selectIt();
    navigator.clipboard.writeText(address).then(() => { button.textContent = 'Copied'; }, selectIt);
  });
}

const year = document.querySelector('[data-year]');
if (year) year.textContent = String(new Date().getFullYear());

// Only stagger siblings arriving together. A single card on a phone never has to wait.
if (!REDUCE && 'IntersectionObserver' in window) {
  const reveal = new IntersectionObserver((entries) => {
    const delays = new Map();
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      const group = target.parentElement;
      if (group.matches('.threads, .cards, .talk-list')) {
        const delay = delays.get(group) || 0;
        target.style.setProperty('--reveal-delay', `${delay}ms`);
        delays.set(group, Math.min(delay + 55, 165));
      }
      target.classList.add('in');
      reveal.unobserve(target);
    }
  }, { rootMargin: '48px 0px' });
  document.querySelectorAll('.reveal').forEach((el) => reveal.observe(el));
}

// The header gets a background once the page has scrolled.
const top = document.querySelector('.top');
const onScroll = () => top?.classList.toggle('scrolled', window.scrollY > 24);
onScroll();
window.addEventListener('scroll', onScroll, { passive: true });

// Full-screen menu for narrow screens.
const menu = document.getElementById('menu');
const menuButton = document.querySelector('.menu-btn');
if (menu && menuButton) {
  const setMenu = (open) => {
    menuButton.setAttribute('aria-expanded', String(open));
    if (open) {
      menu.hidden = false;
      void menu.offsetWidth; // apply the closed state first so the reveal animates
      menu.classList.add('open');
      menu.querySelector('a')?.focus();
    } else {
      menu.classList.remove('open');
      setTimeout(() => { menu.hidden = true; }, REDUCE ? 0 : 700);
    }
  };
  menuButton.addEventListener('click', () => setMenu(menuButton.getAttribute('aria-expanded') !== 'true'));
  menu.querySelector('.close').addEventListener('click', () => {
    setMenu(false);
    menuButton.focus();
  });
  menu.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => setMenu(false)));
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && menuButton.getAttribute('aria-expanded') === 'true') {
      setMenu(false);
      menuButton.focus();
    }
  });
}
