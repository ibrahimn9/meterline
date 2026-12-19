// Opens a screenshot in a full-window viewer. Without this script the links open the image file.
{
  const links = [...document.querySelectorAll('a.shot')];
  const viewer = document.getElementById('viewer');
  const image = document.getElementById('viewer-image');
  const title = document.getElementById('viewer-title');
  let current = 0;

  const show = (index) => {
    current = (index + links.length) % links.length;
    // The image for the theme in use is the one that is displayed.
    const shown = [...links[current].querySelectorAll('img')].find(
      (img) => getComputedStyle(img).display !== 'none',
    );
    image.src = shown.src;
    image.alt = shown.alt;
    const caption = links[current].closest('.gallery li')?.querySelector('p');
    title.textContent = caption?.textContent ?? shown.alt;
    image.parentElement.scrollTo(0, 0);
  };

  links.forEach((link, index) => {
    link.addEventListener('click', (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      show(index);
      viewer.showModal();
    });
  });
  document.getElementById('viewer-prev').addEventListener('click', () => show(current - 1));
  document.getElementById('viewer-next').addEventListener('click', () => show(current + 1));
  document.getElementById('viewer-close').addEventListener('click', () => viewer.close());
  viewer.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') show(current - 1);
    if (event.key === 'ArrowRight') show(current + 1);
  });
}
