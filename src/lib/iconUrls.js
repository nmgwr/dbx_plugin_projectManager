const icons = import.meta.glob("../assets/icons/*.png", { eager: true, query: "?inline", import: "default" });

export function iconUrl(name) {
  return icons[`../assets/icons/${name}.png`] ?? icons["../assets/icons/file.png"];
}
